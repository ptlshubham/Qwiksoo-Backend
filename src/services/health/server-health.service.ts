// EDIT TO: add something to System > Monitoring > Server health: one entry in CORE or RESOURCES.
// Queues (QUEUE_NAMES) and providers (INTEGRATION_PROVIDERS) show up by themselves. Database, cache,
// API and provider results come from health-check.service.ts, so this page and API health agree.
import type { Prisma, sys_health_status } from "@prisma/client";
import os from "os";
import prisma from "../../config/dbPrisma";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import { getLastBackup } from "../backup/backup.service";
import { getActiveIntegration, INTEGRATION_PROVIDERS, INTEGRATION_SERVICES, type ActiveIntegration } from "../integrations/integration.service";
import { getEventLoopDelay } from "../monitoring/event-loop.service";
import { getWorkers } from "../monitoring/pm2.service";
import { cpuTimes, getStorageMetrics } from "../monitoring/server-metrics.service";
import { getQueues, QUEUE_NAMES } from "../queue/queue.service";
import * as redisService from "../redis/redis.service";
import { getSocketServers } from "../socket/socket-stats.service";
import { notifyChanged } from "../socket/socket.service";
import { CHECK_SECONDS, getHealthSnapshot, OUTSIDE_CHECK_SECONDS, runHealthChecks, type HealthSnapshot } from "./health-check.service";

export type HealthCategory = "CORE" | "THIRD_PARTY" | "RESOURCE";

export interface ServerService {
  key: string;
  name: string;
  description: string;
  category: HealthCategory;
}

interface Result {
  status: sys_health_status;
  message: string | null;
  latencyMs: number | null;
}

type Check = ServerService & { run: (snapshot: HealthSnapshot | null) => Promise<Result> | Result };

const TIMEOUT_MS = 10_000;
const KEPT_MS = 25 * 3_600_000;
const RECENT_MS = 15 * 60_000;
const QUEUE_BACKLOG = 1000;
/** A nightly backup is missed once it is this old. */
const BACKUP_MAX_HOURS = 26;
const MAX_UNSAVED = 5000;
const LOCK_KEY = "health:lock";

const result = (status: sys_health_status, message: string | null = null, latencyMs: number | null = null): Result => ({ status, message, latencyMs });
const notSetUp = (message: string) => result("NOT_CONFIGURED", message);

/** The answer the API health check just gave for this service. */
function fromSnapshot(snapshot: HealthSnapshot | null, key: string): Result {
  const status = snapshot?.services[key];
  if (!status?.state) return notSetUp("Not set up");
  if (status.state === "DOWN") return result("DOWN", status.error);
  const ms = status.latencies.at(-1) ?? null;
  return status.state === "DEGRADED" ? result("DEGRADED", "Slow to answer", ms) : result("UP", null, ms);
}

// ---------------------------------------------------------------- core services

async function checkSockets(): Promise<Result> {
  const { connected, items } = await getSocketServers();
  if (!connected) return result("DEGRADED", "Valkey is not connected, so some live updates don't arrive");
  if (!items.length) return result("DOWN", "No socket server is running");
  const connections = items.reduce((sum, item) => sum + item.connections, 0);
  return result("UP", `${items.length} ${items.length === 1 ? "process" : "processes"}, ${connections} connected`);
}

async function checkBackup(): Promise<Result> {
  if (!env.BACKUP_KEY) return notSetUp("BACKUP_KEY is not set, so the database is not backed up");
  const last = await getLastBackup();
  if (!last) return result("DEGRADED", "No backup on record yet");
  const hours = Math.round((Date.now() - Date.parse(last.at)) / 3_600_000);
  if (hours > BACKUP_MAX_HOURS) return result("DEGRADED", `The last backup is ${hours} hours old`);
  return result("UP", `Last one ${hours} hours ago, kept ${last.place === "R2" ? "in R2" : "on this server only"}`);
}

const CORE: Check[] = [
  { key: "database", name: "PostgreSQL", description: "Main database", category: "CORE", run: (s) => fromSnapshot(s, "database") },
  { key: "cache", name: "Valkey", description: "Cache, sign-in codes and the job queues' store", category: "CORE", run: (s) => fromSnapshot(s, "cache") },
  { key: "api", name: "API", description: "Answers the apps and this portal", category: "CORE", run: (s) => fromSnapshot(s, "api") },
  // Installed but not used yet. Give it a real check when it is.
  { key: "search", name: "Elasticsearch", description: "Search", category: "CORE", run: () => notSetUp("Qwiksoo does not use it yet") },
  { key: "socket", name: "Socket.io", description: "Live updates in this portal", category: "CORE", run: checkSockets },
  { key: "backup", name: "Database backup", description: "The encrypted copy made every night", category: "CORE", run: checkBackup },
];

async function checkQueue(name: string): Promise<Result> {
  const start = performance.now();
  const { connected, items } = await getQueues();
  const queue = items.find((item) => item.name === name);
  if (!connected || !queue) return result("DOWN", "Valkey is not connected");
  const ms = Math.round(performance.now() - start);
  if (!queue.workers) return result("DOWN", `No worker is running: ${queue.waiting} waiting`, ms);
  const counts = `${queue.waiting} waiting, ${queue.active} active, ${queue.failed} failed`;
  return queue.waiting > QUEUE_BACKLOG ? result("DEGRADED", `Too many are waiting: ${counts}`, ms) : result("UP", counts, ms);
}

const queueChecks = (): Check[] =>
  QUEUE_NAMES.map((name) => ({ key: `queue:${name}`, name: `Queue · ${name}`, description: `Background jobs in "${name}"`, category: "CORE", run: () => checkQueue(name) }));

// ---------------------------------------------------------------- third-party APIs

const PROVIDER_HOSTS: Record<string, (active: ActiveIntegration) => string[]> = {
  razorpay: () => ["api.razorpay.com"],
  smtp: ({ values }) => [values.host],
  msg91: () => ["control.msg91.com", "api.msg91.com"],
  smsforyou: ({ values }) => Object.values(values).flatMap((value) => /^https:\/\/([^/:?]+)/.exec(value)?.[1] ?? []),
  r2: () => ["r2.cloudflarestorage.com"],
  firebase: () => ["fcm.googleapis.com", "oauth2.googleapis.com"],
};

/** Did a real call to one of these hosts fail lately: no answer, a 5xx or a 429. Other 4xx are usually our own mistake. */
async function failedLately(hosts: string[]): Promise<boolean> {
  const rows = await prisma.sys_error_log.findMany({
    where: { lastSeenAt: { gte: new Date(Date.now() - RECENT_MS) } },
    orderBy: { lastSeenAt: "desc" },
    take: 200,
    select: { context: true },
  });
  return rows.some(({ context }) => {
    const { http, details } = (context ?? {}) as { http?: { url?: string; status?: number }; details?: { hostname?: string } };
    const host = /^https?:\/\/([^/:?]+)/.exec(http?.url ?? "")?.[1] ?? details?.hostname ?? "";
    const status = http?.status;
    return hosts.some((known) => known && host.endsWith(known)) && (status === undefined || status >= 500 || status === 429);
  });
}

const providerChecks = (): Check[] =>
  INTEGRATION_PROVIDERS.map((provider) => ({
    key: `provider:${provider.code}`,
    name: provider.name,
    description: INTEGRATION_SERVICES.find((service) => service.id === provider.service)!.description,
    category: "THIRD_PARTY",
    run: async (snapshot) => {
      const active = await getActiveIntegration(provider.service);
      if (!active) return notSetUp("Not set up");
      if (active.provider !== provider.code) {
        return notSetUp(`Not in use: ${INTEGRATION_PROVIDERS.find((p) => p.code === active.provider)?.name ?? "another provider"} is`);
      }
      // With FILE_STORAGE=local that service checks this server's disk, not the provider.
      if (provider.service === "storage" && env.FILE_STORAGE === "local") return notSetUp("Not in use: files are saved on this server");
      const now = fromSnapshot(snapshot, provider.service);
      const failing = now.status === "UP" && (await failedLately(PROVIDER_HOSTS[provider.code]?.(active) ?? []));
      return failing ? { ...now, status: "DEGRADED", message: "Some of our calls to it failed in the last 15 minutes" } : now;
    },
  }));

// ---------------------------------------------------------------- server resources

let lastCpu = cpuTimes();

function cpuSinceLastCheck(): number {
  const now = cpuTimes();
  const total = now.total - lastCpu.total;
  const used = total - (now.idle - lastCpu.idle);
  lastCpu = now;
  return total ? Math.round((used / total) * 1000) / 10 : 0;
}

const usage = (percent: number, warnAt: number, downAt = Infinity) =>
  result(percent > downAt ? "DOWN" : percent > warnAt ? "DEGRADED" : "UP", `${percent}% used`);

async function checkPm2(): Promise<Result> {
  const { managed, items } = await getWorkers();
  if (!managed || !items.length) return notSetUp("The API is not running under pm2");
  const named = (status: string) => items.filter((item) => item.status === status).map((item) => item.name).join(", ");
  if (named("errored")) return result("DOWN", `Crashed: ${named("errored")}`);
  // It may be stopped on purpose, so a warning and not an outage.
  if (named("stopped")) return result("DEGRADED", `Stopped: ${named("stopped")}`);
  return result("UP", `${items.length} ${items.length === 1 ? "process" : "processes"} online`);
}

const RESOURCES: Check[] = [
  { key: "cpu", name: "CPU", description: "Average use since the last check", category: "RESOURCE", run: () => usage(cpuSinceLastCheck(), 85) },
  {
    key: "memory",
    name: "Memory",
    description: "Memory of the whole server in use",
    category: "RESOURCE",
    run: () => usage(Math.round((1 - os.freemem() / os.totalmem()) * 1000) / 10, 85, 97),
  },
  {
    key: "disk",
    name: "Disk",
    description: "Space used on the disk the API runs from",
    category: "RESOURCE",
    run: async () => {
      const disk = await getStorageMetrics();
      return disk ? usage(disk.percent, 90, 97) : notSetUp("Can't be read on this system");
    },
  },
  {
    key: "event-loop",
    name: "Event loop",
    description: "How long the API process keeps work waiting (p99)",
    category: "RESOURCE",
    run: async () => {
      const ms = await getEventLoopDelay();
      if (ms === null) return result("DEGRADED", "The API has not reported it lately");
      return result(ms > 500 ? "DEGRADED" : "UP", `p99 delay ${ms} ms`);
    },
  },
  { key: "pm2", name: "pm2 processes", description: "Processes pm2 runs for this app", category: "RESOURCE", run: checkPm2 },
];

const allChecks = (): Check[] => [...CORE, ...queueChecks(), ...providerChecks(), ...RESOURCES];

export const getServerServices = (): ServerService[] => allChecks().map(({ key, name, description, category }) => ({ key, name, description, category }));

// ---------------------------------------------------------------- running

async function runOne(check: Check, snapshot: HealthSnapshot | null): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Result>((resolve) => {
    timer = setTimeout(() => resolve(result("DOWN", `It did not answer within ${TIMEOUT_MS / 1000} seconds.`)), TIMEOUT_MS);
  });
  const answer = Promise.resolve()
    .then(() => check.run(snapshot))
    .catch((error: unknown) => {
      logger.warn("[server-health] check failed", { error });
      return result("DOWN", "It did not answer.");
    });
  const first = await Promise.race([answer, timeout]);
  clearTimeout(timer);
  return first;
}

// Results the database could not take, for example because it was the one that was down.
let unsaved: Prisma.sys_health_checkCreateManyInput[] = [];

async function runChecks(withOutside: boolean): Promise<void> {
  await runHealthChecks(withOutside);
  const snapshot = await getHealthSnapshot();
  const due = allChecks().filter((check) => withOutside || check.category !== "THIRD_PARTY");
  const results = await Promise.all(due.map((check) => runOne(check, snapshot)));

  const checkedAt = new Date();
  const rows = [...unsaved, ...due.map((check, i) => ({ ...results[i], message: results[i].message?.slice(0, 200), serviceKey: check.key, checkedAt }))];
  try {
    await prisma.sys_health_check.createMany({ data: rows });
    unsaved = [];
  } catch (error) {
    unsaved = rows.slice(-MAX_UNSAVED);
    logger.warn("[server-health] results not saved", { error });
  }
  notifyChanged("health");
  notifyChanged("monitoring");
}

let running: Promise<void> | null = null;

/** Runs every check of API health and Server health now. A second call while one is running waits for the first. */
export function runAllChecks(withOutside = true): Promise<void> {
  running ??= runChecks(withOutside).finally(() => {
    running = null;
  });
  return running;
}

/** One scheduled round; a lock picks one process. Without Redis the API checks for itself and the worker waits. */
export async function runScheduledChecks(withoutRedis: boolean): Promise<void> {
  if (running) return;
  const won = await redisService.setIfNotExists(LOCK_KEY, 1, CHECK_SECONDS - 10);
  if (!won && (!withoutRedis || (await redisService.ping()))) return;
  const last = (await getHealthSnapshot())?.outsideRanAt;
  await runAllChecks(!last || Date.now() - Date.parse(last) >= (OUTSIDE_CHECK_SECONDS - 5) * 1000);
}

export async function cleanServerHealth(): Promise<number> {
  return (await prisma.sys_health_check.deleteMany({ where: { checkedAt: { lt: new Date(Date.now() - KEPT_MS) } } })).count;
}
