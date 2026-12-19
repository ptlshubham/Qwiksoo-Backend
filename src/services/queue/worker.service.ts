// EDIT TO: give a queue its work: one entry in WORK. Started by src/worker.ts, or by the API in development.
// Read docs/queue/QUEUE_SERVICE.md first.
import { Worker, type Job } from "bullmq";
import { env } from "../../config/env";
import { QUEUE_PREFIX, queueConnection } from "../../config/redis";
import { logger } from "../../utils/logger";
import { runBackup } from "../backup/backup.service";
import { captureJobError, cleanErrorLogs } from "../error-log/error-store.service";
import { cleanHealthHistory } from "../health/health-check.service";
import { cleanServerHealth } from "../health/server-health.service";
import { runEmailJob } from "../mail/email-queue.service";
import { cleanEndpointStats } from "../monitoring/endpoint-stats.service";
import { notifyChanged } from "../socket/socket.service";
import { getQueue, QUEUE_NAMES, type QueueName } from "./queue.service";

interface QueueWork {
  /** Jobs one process runs at the same time. */
  concurrency: number;
  /** `stopping` fires when the process has to end: stop a long job, it is tried again later. */
  run: (job: Job, stopping: AbortSignal) => Promise<unknown>;
  /** Job name -> when it runs, as a cron time in India. */
  schedule: Record<string, string>;
}

const TIME_ZONE = "Asia/Kolkata";

const CLEAN_UPS: Record<string, () => Promise<number>> = {
  "clean-error-logs": cleanErrorLogs,
  "clean-health-history": cleanHealthHistory,
  "clean-monitoring": async () => (await cleanServerHealth()) + (await cleanEndpointStats()),
};

const WORK: Record<QueueName, QueueWork> = {
  email: { concurrency: 5, run: runEmailJob, schedule: {} },
  maintenance: {
    concurrency: 1,
    run: async (job) => {
      const cleanUp = CLEAN_UPS[job.name];
      if (!cleanUp) throw new Error(`Unknown maintenance job "${job.name}"`);
      logger.info(`[maintenance] ${job.name} removed ${await cleanUp()} row(s)`);
    },
    schedule: { "clean-monitoring": "17 * * * *", "clean-error-logs": "30 3 * * *", "clean-health-history": "40 3 * * *" },
  },
  backup: {
    concurrency: 1,
    run: (_job, stopping) => runBackup(stopping),
    schedule: env.BACKUP_KEY ? { "database-backup": "15 2 * * *" } : {},
  },
};

async function saveSchedule(name: QueueName): Promise<void> {
  const queue = getQueue(name);
  const wanted = WORK[name].schedule;
  const saved = await queue.getJobSchedulers();
  for (const [job, pattern] of Object.entries(wanted)) {
    // Saving it again would drop a run that is overdue because no worker was running.
    if (saved.some((s) => s.key === job && s.pattern === pattern && s.tz === TIME_ZONE)) continue;
    await queue.upsertJobScheduler(job, { pattern, tz: TIME_ZONE }, { name: job });
  }
  for (const { key } of saved) if (!(key in wanted)) await queue.removeJobScheduler(key);
}

function openWorker(name: QueueName, stopping: AbortSignal): Worker {
  const { concurrency, run } = WORK[name];
  const worker = new Worker(name, (job) => run(job, stopping), { connection: queueConnection, prefix: QUEUE_PREFIX, concurrency });

  // "ready" comes once, as soon as Redis answers.
  worker.on("ready", () => void saveSchedule(name).catch((error: unknown) => logger.error("[worker] timed jobs not saved", { queue: name, error })));
  worker.on("error", (error) => logger.warn("[worker] connection error", { queue: name, error }));
  worker.on("completed", () => notifyChanged("monitoring"));
  worker.on("failed", (job, error) => {
    const fields = { queue: name, job: job?.name, jobId: job?.id, attempt: job?.attemptsMade };
    // finishedOn is only set after the last try.
    if (!job || job.finishedOn) captureJobError(`[worker] ${name} job failed`, error, fields);
    else logger.warn(`[worker] ${name} job failed, it will be tried again`, { ...fields, error });
    notifyChanged("monitoring");
  });
  return worker;
}

/** Starts this process's workers. The function it returns waits for the running jobs. */
export function startWorkers(): () => Promise<void> {
  const unknown = env.WORKER_QUEUES.filter((name) => !(name in WORK));
  if (unknown.length) throw new Error(`WORKER_QUEUES has no queue called ${unknown.join(", ")}. Use: ${QUEUE_NAMES.join(", ")}`);
  const names = env.WORKER_QUEUES.length ? (env.WORKER_QUEUES as QueueName[]) : QUEUE_NAMES;
  if (names.includes("backup") && !env.BACKUP_KEY) logger.warn("[backup] BACKUP_KEY is not set, so the database is not backed up");

  const stopping = new AbortController();
  const workers = names.map((name) => openWorker(name, stopping.signal));
  logger.info(`[worker] running: ${names.join(", ")}`);
  return async () => {
    stopping.abort();
    await Promise.all(workers.map((worker) => worker.close()));
  };
}
