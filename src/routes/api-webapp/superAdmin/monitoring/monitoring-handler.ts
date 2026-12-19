import { findWorker, getWorkers, runWorkerAction, type WorkerAction, type Workers } from "../../../../services/monitoring/pm2.service";
import {
  getPostgresMetrics,
  getStorageMetrics,
  getSystemMetrics,
  getValkeyMetrics,
  type PostgresMetrics,
  type StorageMetrics,
  type SystemMetrics,
  type ValkeyMetrics,
} from "../../../../services/monitoring/server-metrics.service";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import { getQueues, runJobAction, runQueueAction, type JobAction, type QueueAction, type Queues } from "../../../../services/queue/queue.service";
import { notifyChanged } from "../../../../services/socket/socket.service";
import { NotFoundError } from "../../../../utils/api-errors";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";

// ---------------------------------------------------------------- health score

interface HealthCheck {
  key: string;
  label: string;
  /** OFF = not set up here. Not a problem, so it costs no points. */
  state: "OK" | "WARNING" | "CRITICAL" | "OFF";
  detail: string;
  penalty: number;
}

function usageCheck(key: string, label: string, percent: number | undefined, warning: number, critical: number): HealthCheck {
  if (percent === undefined) return { key, label, state: "OFF", detail: "Can't be read on this system", penalty: 0 };
  const detail = `${percent}% used`;
  if (percent > 95) return { key, label, state: "CRITICAL", detail, penalty: critical };
  if (percent > 85) return { key, label, state: "WARNING", detail, penalty: warning };
  return { key, label, state: "OK", detail, penalty: 0 };
}

function databaseCheck(postgres: PostgresMetrics): HealthCheck {
  const base = { key: "database", label: "PostgreSQL" };
  if (!postgres) return { ...base, state: "CRITICAL", detail: "Not connected", penalty: 25 };
  if (postgres.idleInTransaction > 5) {
    return { ...base, state: "WARNING", detail: `${postgres.idleInTransaction} connections wait inside an open transaction`, penalty: 5 };
  }
  return { ...base, state: "OK", detail: `${postgres.connections} of ${postgres.maxConnections} connections`, penalty: 0 };
}

function cacheCheck(valkey: ValkeyMetrics): HealthCheck {
  const base = { key: "cache", label: "Valkey" };
  if (!valkey) return { ...base, state: "WARNING", detail: "Not connected", penalty: 10 };
  return { ...base, state: "OK", detail: `${valkey.totalKeys} ${valkey.totalKeys === 1 ? "key" : "keys"}`, penalty: 0 };
}

function workersCheck({ managed, items }: Workers): HealthCheck {
  const base = { key: "workers", label: "Workers" };
  if (!managed) return { ...base, state: "OFF", detail: "The API is not running under pm2", penalty: 0 };
  const down = items.filter((item) => item.status !== "online").length;
  const detail = `${items.length - down} of ${items.length} online`;
  return down ? { ...base, state: "CRITICAL", detail, penalty: down * 15 } : { ...base, state: "OK", detail, penalty: 0 };
}

function queuesCheck({ connected, items }: Queues): HealthCheck {
  const base = { key: "queues", label: "Background jobs" };
  if (!connected) return { ...base, state: "OFF", detail: "Needs Valkey", penalty: 0 };
  if (!items.length) return { ...base, state: "OFF", detail: "No queue is set up yet", penalty: 0 };
  const idle = items.filter((queue) => !queue.workers).map((queue) => queue.name);
  if (idle.length) return { ...base, state: "CRITICAL", detail: `No worker is running for ${idle.join(", ")}`, penalty: 20 };
  const failed = items.reduce((sum, queue) => sum + queue.failed, 0);
  if (!failed) return { ...base, state: "OK", detail: "No failed jobs", penalty: 0 };
  return {
    ...base,
    state: failed > 10 ? "CRITICAL" : "WARNING",
    detail: `${failed} failed ${failed === 1 ? "job" : "jobs"}`,
    penalty: Math.min(20, failed * 2),
  };
}

interface Metrics {
  system: SystemMetrics;
  storage: StorageMetrics;
  postgres: PostgresMetrics;
  valkey: ValkeyMetrics;
  workers: Workers;
  queues: Queues;
}

async function collect(): Promise<Metrics> {
  const [system, storage, postgres, valkey, workers, queues] = await Promise.all([
    getSystemMetrics(),
    getStorageMetrics(),
    getPostgresMetrics(),
    getValkeyMetrics(),
    getWorkers(),
    getQueues(),
  ]);
  return { system, storage, postgres, valkey, workers, queues };
}

/** Starts at 100; every problem takes points off. */
function scoreOf({ system, storage, postgres, valkey, workers, queues }: Metrics) {
  const checks = [
    databaseCheck(postgres),
    cacheCheck(valkey),
    usageCheck("memory", "Memory", system.memory.percent, 10, 20),
    usageCheck("disk", "Disk", storage?.percent, 5, 15),
    workersCheck(workers),
    queuesCheck(queues),
  ];
  return { score: Math.max(0, 100 - checks.reduce((sum, check) => sum + check.penalty, 0)), checks };
}

export async function getOverview() {
  const metrics = await collect();
  const { system, postgres, valkey, workers, queues } = metrics;
  return {
    ...scoreOf(metrics),
    system,
    postgres: postgres && { version: postgres.version, connections: postgres.connections, activeQueries: postgres.activeQueries, maxConnections: postgres.maxConnections },
    valkey: valkey && { product: valkey.product, version: valkey.version, usedMemory: valkey.usedMemory },
    workers: { managed: workers.managed, total: workers.items.length, online: workers.items.filter((item) => item.status === "online").length },
    queues,
  };
}

// ---------------------------------------------------------------- actions

const audit = (actor: PlatformUser, meta: SessionMeta, action: string, targetType: string, targetLabel: string) =>
  writeAuditLog({ actor, category: "SETTINGS", action, targetType, targetLabel: targetLabel.slice(0, 255), meta });

/** Written down first: the restart can end this process. */
export async function changeWorker(id: number, action: WorkerAction, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  const worker = await findWorker(id);
  await audit(actor, meta, action === "reload" ? "Reloaded a process" : "Restarted a process", "worker", worker.name);
  await runWorkerAction([worker], action);
  notifyChanged("monitoring");
}

export async function restartAllWorkers(actor: PlatformUser, meta: SessionMeta): Promise<void> {
  const { items } = await getWorkers();
  if (!items.length) throw new NotFoundError("No processes are running under pm2.");
  await audit(actor, meta, "Restarted every process", "worker", items.map((item) => item.name).join(", "));
  await runWorkerAction(items, "restart");
  notifyChanged("monitoring");
}

const QUEUE_AUDIT: Record<QueueAction, string> = {
  pause: "Paused a queue",
  resume: "Resumed a queue",
  "retry-failed": "Retried a queue's failed jobs",
  "clean-failed": "Deleted a queue's failed jobs",
};

const JOB_AUDIT: Record<JobAction, string> = { retry: "Retried a job", promote: "Ran a delayed job early", remove: "Deleted a job" };

export async function changeQueue(name: string, action: QueueAction, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  await runQueueAction(name, action);
  await audit(actor, meta, QUEUE_AUDIT[action], "queue", name);
  notifyChanged("monitoring");
}

export async function changeJob(queue: string, id: string, action: JobAction, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  const name = await runJobAction(queue, id, action);
  await audit(actor, meta, JOB_AUDIT[action], "job", `${name} (${queue} #${id})`);
  notifyChanged("monitoring");
}
