// EDIT TO: add a background queue: its name and retries here, its work in worker.service.ts.
// Add a job with addJob(). Monitoring shows every queue by itself. Read docs/queue/QUEUE_SERVICE.md first.
import { Queue, type JobsOptions, type JobType } from "bullmq";
import { env } from "../../config/env";
import { isRedisReady, QUEUE_PREFIX, queueConnection } from "../../config/redis";
import { ApiError, ConflictError, NotFoundError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import { redactText } from "../error-log/error-details";
import { notifyChanged } from "../socket/socket.service";

export const QUEUE_NAMES = ["email", "maintenance", "backup"] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

const RETRIES: Record<QueueName, JobsOptions> = {
  // 10 s, 20 s, 40 s ... the last try is about 20 minutes after the first.
  email: { attempts: 8, backoff: { type: "exponential", delay: 10_000 } },
  maintenance: { attempts: 3, backoff: { type: "exponential", delay: 60_000 } },
  backup: { attempts: 3, backoff: { type: "fixed", delay: 10 * 60_000 } },
};

/** In seconds. Failed jobs stay longer, so someone can look at them and retry. */
const KEEP: JobsOptions = {
  removeOnComplete: { age: 86_400, count: 1000 },
  removeOnFail: { age: 14 * 86_400, count: 5000 },
};

export const JOB_STATUSES = ["active", "waiting", "delayed", "failed", "completed"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type QueueAction = "pause" | "resume" | "retry-failed" | "clean-failed";
export type JobAction = "retry" | "promote" | "remove";

export interface JobQuery {
  page: number;
  pageSize: number;
  queue?: string;
  status?: JobStatus;
  sort: "createdAt" | "processedAt" | "name" | "attemptsMade";
  direction: "asc" | "desc";
}

const STATUS_TYPES: Record<JobStatus, JobType[]> = {
  active: ["active"],
  waiting: ["waiting", "prioritized", "waiting-children"],
  delayed: ["delayed"],
  failed: ["failed"],
  completed: ["completed"],
};

/** The newest jobs read per queue and status. Completed jobs can run into the thousands. */
const MAX_JOBS = 200;
const CLEAN_LIMIT = 1000;

const queues = new Map<string, Queue>();

const isQueueName = (name: string): name is QueueName => (QUEUE_NAMES as readonly string[]).includes(name);

export function getQueue(name: string): Queue {
  if (!isQueueName(name)) throw new NotFoundError("Queue not found");
  let queue = queues.get(name);
  if (!queue) {
    // Fail fast while Redis is down; only workers retry forever.
    queue = new Queue(name, {
      connection: { ...queueConnection, maxRetriesPerRequest: 1 },
      prefix: QUEUE_PREFIX,
      defaultJobOptions: { ...KEEP, ...RETRIES[name] },
    });
    queue.on("error", (error) => logger.warn("[queue] connection error", { queue: name, error }));
    queues.set(name, queue);
  }
  return queue;
}

/** Returns once the job is stored. Jobs can run twice after a crash, so doing one again must be harmless. */
export async function addJob(queue: QueueName, name: string, data: object, options?: Pick<JobsOptions, "priority" | "delay" | "jobId">): Promise<void> {
  if (!isRedisReady()) throw new ApiError(503, "This is unavailable right now. Please try again shortly.", "QUEUE_UNAVAILABLE");
  await getQueue(queue).add(name, data, options);
  notifyChanged("monitoring");
}

/** For actions: reading shows "not connected" instead. */
function connectedQueue(name: string): Queue {
  const queue = getQueue(name);
  if (!isRedisReady()) throw new ConflictError("Redis is not connected, so queues can't be changed right now.");
  return queue;
}

export async function getQueues() {
  if (!isRedisReady()) return { connected: false, items: [] };
  const items = await Promise.all(
    QUEUE_NAMES.map(async (name) => {
      const queue = getQueue(name);
      const [counts, paused, workers] = await Promise.all([
        queue.getJobCounts(...Object.values(STATUS_TYPES).flat()),
        queue.isPaused(),
        // Redis lists the clients of all its databases, so leave out another environment's workers.
        queue.getWorkers().then((list) => list.filter((worker) => Number(worker.db) === env.REDIS_DB).length),
      ]);
      const total = (status: JobStatus) => STATUS_TYPES[status].reduce((sum, type) => sum + (counts[type] ?? 0), 0);
      return {
        name,
        paused,
        /** Processes that take its jobs. */
        workers,
        waiting: total("waiting"),
        active: total("active"),
        delayed: total("delayed"),
        completed: total("completed"),
        failed: total("failed"),
      };
    })
  );
  return { connected: true, items };
}

export type Queues = Awaited<ReturnType<typeof getQueues>>;

const isoDate = (ms?: number) => (ms ? new Date(ms).toISOString() : null);

async function readJobs(queue: string, status: JobStatus) {
  const jobs = await getQueue(queue).getJobs(STATUS_TYPES[status], 0, MAX_JOBS - 1);
  // A job removed while the list is read comes back empty.
  return jobs.filter(Boolean).map((job) => ({
    id: String(job.id),
    name: job.name,
    queue,
    status,
    createdAt: isoDate(job.timestamp),
    processedAt: isoDate(job.processedOn),
    finishedAt: isoDate(job.finishedOn),
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts.attempts || 1,
    failedReason: job.failedReason ? redactText(job.failedReason.slice(0, 500)) : null,
  }));
}

/** Sorted here, before the page is cut: the portal only has one page. The job's own data is never returned. */
export async function listJobs({ page, pageSize, queue, status, sort, direction }: JobQuery) {
  if (queue) getQueue(queue);
  if (!isRedisReady()) return { items: [], total: 0, page, pageSize, queues: QUEUE_NAMES };

  const names = queue ? [queue] : QUEUE_NAMES;
  const statuses = status ? [status] : JOB_STATUSES;
  const jobs = (await Promise.all(names.flatMap((name) => statuses.map((s) => readJobs(name, s))))).flat();

  const sign = direction === "asc" ? 1 : -1;
  jobs.sort((a, b) => {
    const [x, y] = [a[sort], b[sort]];
    // A job that has not run yet has no processedAt: last in both directions.
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return (typeof x === "number" ? x - (y as number) : x.localeCompare(y as string)) * sign;
  });
  return { items: jobs.slice((page - 1) * pageSize, page * pageSize), total: jobs.length, page, pageSize, queues: QUEUE_NAMES };
}

export async function runQueueAction(name: string, action: QueueAction): Promise<void> {
  const queue = connectedQueue(name);
  if (action === "pause") await queue.pause();
  if (action === "resume") await queue.resume();
  if (action === "retry-failed") await queue.retryJobs({ state: "failed" });
  if (action === "clean-failed") {
    // Removes a limited number at a time.
    while ((await queue.clean(0, CLEAN_LIMIT, "failed")).length === CLEAN_LIMIT);
  }
}

/** Returns the job's name, for the audit log. */
export async function runJobAction(queueName: string, id: string, action: JobAction): Promise<string> {
  const job = await connectedQueue(queueName).getJob(id);
  if (!job) throw new NotFoundError("This job no longer exists. Refresh the list.");
  const state = await job.getState();

  if (action === "retry") {
    if (state !== "failed") throw new ConflictError("Only a failed job can be retried.");
    await job.retry();
  }
  if (action === "promote") {
    if (state !== "delayed") throw new ConflictError("Only a delayed job can be run early.");
    await job.promote();
  }
  if (action === "remove") {
    if (state === "active") throw new ConflictError("This job is running. Wait until it finishes, then remove it.");
    if (state === "delayed" && job.repeatJobKey) throw new ConflictError("This job runs by itself at a fixed time, so it can't be removed. Pause the queue to stop it.");
    await job.remove();
  }
  return job.name;
}
