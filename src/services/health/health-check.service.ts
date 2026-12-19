// EDIT TO: add a service to check (System > API health): one entry in HEALTH_SERVICES, then run the seeder.
// The latest results live in memory with a copy in Redis, so an outage of Redis or the database is
// still seen, and is written to the tables once the database answers again.
import type { Prisma, sys_incident_impact } from "@prisma/client";
import axios from "axios";
import { createHmac } from "crypto";
import { constants } from "fs";
import { access } from "fs/promises";
import path from "path";
import prisma from "../../config/dbPrisma";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import { getActiveIntegration, INTEGRATION_PROVIDERS, INTEGRATION_SERVICES, type IntegrationServiceId } from "../integrations/integration.service";
import * as redisService from "../redis/redis.service";

export type ServiceState = "OPERATIONAL" | "DEGRADED" | "DOWN";

/** What is wrong, or null when it works. "off" = not set up, so there is nothing to check. */
type CheckResult = string | null;
const OFF = "off";

export interface HealthService {
  key: string;
  name: string;
  target: string;
  icon: string;
  impact: sys_incident_impact;
  /** What people notice while it is down. Shown on the incident. */
  consequence: string;
  slowMs: number;
  /** Calls another company's server, so it is checked less often. */
  outside?: boolean;
  check: () => Promise<CheckResult>;
}

interface Outage {
  startedAt: string;
  resolvedAt: string | null;
  error: string;
}

export interface ServiceStatus {
  state: ServiceState | null;
  error: string | null;
  checkedAt: string;
  latencies: number[];
  failures: number;
  failingSince: string | null;
  /** Still open, or not in sys_incident yet. */
  outages: Outage[];
  /** Counts not in sys_service_day yet, by day ("2026-12-19"). */
  unsaved: Record<string, { checks: number; failed: number; slow: number }>;
}

export interface EndpointStatus {
  name: string;
  method: string;
  path: string;
  ok: boolean;
  status: number | null;
  ms: number;
  checkedAt: string;
}

export interface HealthSnapshot {
  ranAt: string;
  outsideRanAt: string | null;
  services: Record<string, ServiceStatus>;
  endpoints: EndpointStatus[];
}

export const CHECK_SECONDS = 60;
export const OUTSIDE_CHECK_SECONDS = 300;
export const HISTORY_DAYS = 90;
const FAILURES_FOR_INCIDENT = 3;
const LATENCIES_KEPT = 20;
const TIMEOUT_MS = 10_000;
const STATE_KEY = "health:state";
const NO_ANSWER = "It did not answer.";

/** Sent by our own checks, so they are not counted as traffic. The same in the API and the worker, and nobody else can guess it. */
export const HEALTH_CHECK_REQUEST_ID = `health-check-${createHmac("sha256", env.PLATFORM_JWT_SECRET).update("health-check").digest("hex").slice(0, 32)}`;

// ---------------------------------------------------------------- what is checked

const callApi = (url: string) =>
  axios.get(`${env.API_INTERNAL_URL}${url}`, {
    headers: { "X-Request-Id": HEALTH_CHECK_REQUEST_ID },
    timeout: TIMEOUT_MS,
    validateStatus: () => true,
  });

async function checkIntegrationInUse(id: IntegrationServiceId): Promise<CheckResult> {
  const active = await getActiveIntegration(id);
  const check = INTEGRATION_PROVIDERS.find((p) => p.code === active?.provider)?.check;
  return active && check ? check(active.values, active.secrets, active.mode) : OFF;
}

/** With FILE_STORAGE=local the files are on this server, so its folder is checked instead. */
const LOCAL_STORAGE: Partial<HealthService> = {
  target: "This server's disk",
  check: async () => {
    await access(path.resolve(env.UPLOAD_DIR), constants.R_OK | constants.W_OK);
    return null;
  },
};

function integrationService(id: IntegrationServiceId, icon: string, impact: sys_incident_impact, own: Partial<HealthService> = {}): HealthService {
  const service = INTEGRATION_SERVICES.find((s) => s.id === id)!;
  return {
    key: id,
    name: service.label,
    target: "Integration in use",
    icon,
    impact,
    consequence: service.consequence,
    slowMs: 4000,
    outside: true,
    check: () => checkIntegrationInUse(id),
    ...own,
  };
}

export const HEALTH_SERVICES: HealthService[] = [
  {
    key: "api",
    name: "API",
    target: "GET /health",
    icon: "server",
    impact: "MAJOR",
    consequence: "The apps and this portal can't load or save anything.",
    slowMs: 1000,
    check: async () => ((await callApi("/health")).status === 200 ? null : NO_ANSWER),
  },
  {
    key: "database",
    name: "Database",
    target: "PostgreSQL",
    icon: "database",
    impact: "MAJOR",
    consequence: "Nothing can be loaded or saved, and nobody can sign in.",
    slowMs: 500,
    check: async () => {
      await prisma.$queryRaw`SELECT 1`;
      return null;
    },
  },
  {
    key: "cache",
    name: "Cache",
    target: "Valkey",
    icon: "layers",
    impact: "MAJOR",
    consequence: "Verification codes and two-step sign-in stop working, and pages load more slowly.",
    slowMs: 200,
    check: async () => ((await redisService.ping()) ? null : NO_ANSWER),
  },
  integrationService("payments", "card", "MAJOR"),
  integrationService("email", "mail-outline", "MAJOR"),
  integrationService("sms", "message-square", "MINOR"),
  integrationService("storage", "package", "MINOR", env.FILE_STORAGE === "local" ? LOCAL_STORAGE : {}),
  integrationService("push", "bell", "MINOR"),
];

/** Real requests to our own API. `expected` is the healthy answer; 401 proves the sign-in guard works. */
const ENDPOINTS = [
  { name: "Health", path: "/health", url: "/health", expected: 200 },
  { name: "App version check", path: "/app/version-check", url: "/app/version-check?platform=android&version=1.0.0", expected: 200 },
  { name: "Portal sign-in guard", path: "/superAdmin/auth/me", url: "/superAdmin/auth/me", expected: 401 },
];

// ---------------------------------------------------------------- one check

async function timed(check: () => Promise<CheckResult>): Promise<{ result: CheckResult; ms: number }> {
  const start = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`It did not answer within ${TIMEOUT_MS / 1000} seconds.`), TIMEOUT_MS);
  });
  // The reason goes to the log only: an exception's text can hold hosts and user names.
  const answer = check().catch((error: unknown) => {
    logger.warn("[health] check failed", { error });
    return NO_ANSWER;
  });
  const result = await Promise.race([answer, timeout]);
  clearTimeout(timer);
  return { result, ms: Math.round(performance.now() - start) };
}

/** Local date as "2026-12-19". */
export function dayKey(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** The status after one more check. Touches nothing else, so the incident rules can be tested alone. */
export function nextStatus(before: ServiceStatus | undefined, result: CheckResult, ms: number, slowMs: number, at: Date): ServiceStatus {
  const now = at.toISOString();
  const off = result === OFF;
  const error = off ? null : result;
  const slow = result === null && ms > slowMs;
  const latencies = before?.latencies ?? [];
  const status: ServiceStatus = {
    state: off ? null : error ? "DOWN" : slow ? "DEGRADED" : "OPERATIONAL",
    error,
    checkedAt: now,
    latencies: result === null ? [...latencies, ms].slice(-LATENCIES_KEPT) : latencies,
    failures: error ? (before?.failures ?? 0) + 1 : 0,
    failingSince: error ? (before?.failingSince ?? now) : null,
    outages: (before?.outages ?? []).map((outage) => ({ ...outage })),
    unsaved: { ...before?.unsaved },
  };

  if (!off) {
    const day = status.unsaved[dayKey(at)] ?? { checks: 0, failed: 0, slow: 0 };
    status.unsaved[dayKey(at)] = { checks: day.checks + 1, failed: day.failed + (error ? 1 : 0), slow: day.slow + (slow ? 1 : 0) };
  }

  const open = status.outages.find((outage) => !outage.resolvedAt);
  if (open && !error) open.resolvedAt = now;
  if (error && !open && status.failures >= FAILURES_FOR_INCIDENT) {
    status.outages.push({ startedAt: status.failingSince ?? now, resolvedAt: null, error });
  }
  return status;
}

async function checkEndpoints(): Promise<EndpointStatus[]> {
  return Promise.all(
    ENDPOINTS.map(async (endpoint) => {
      let status: number | null = null;
      const { ms } = await timed(async () => {
        status = (await callApi(endpoint.url)).status;
        return null;
      });
      return { name: endpoint.name, method: "GET", path: endpoint.path, ok: status === endpoint.expected, status, ms, checkedAt: new Date().toISOString() };
    })
  );
}

// ---------------------------------------------------------------- saving

async function saveOutage(tx: Prisma.TransactionClient, row: { id: string; name: string }, service: HealthService, outage: Outage): Promise<void> {
  const resolvedAt = outage.resolvedAt ? new Date(outage.resolvedAt) : null;
  const startedAt = new Date(outage.startedAt);
  // Already open, for example from before a restart that lost the state: the same outage.
  const open = await tx.sys_incident.findFirst({ where: { serviceId: row.id, resolvedAt: null }, select: { id: true } });
  if (open) {
    if (resolvedAt) await tx.sys_incident.update({ where: { id: open.id }, data: { resolvedAt }, select: { id: true } });
    return;
  }
  await tx.sys_incident.upsert({
    where: { serviceId_startedAt: { serviceId: row.id, startedAt } },
    create: { serviceId: row.id, title: `${row.name} is down`, impact: service.impact, summary: `${outage.error} ${service.consequence}`, startedAt, resolvedAt },
    update: { resolvedAt },
    select: { id: true },
  });
}

/** Moves the unsaved counts and outages to the tables, all or nothing. */
async function saveHistory(services: HealthSnapshot["services"]): Promise<void> {
  const rows = await prisma.sys_service.findMany({ select: { id: true, key: true, name: true } });
  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      const status = services[row.key];
      const service = HEALTH_SERVICES.find((s) => s.key === row.key);
      if (!status || !service) continue;
      for (const [key, count] of Object.entries(status.unsaved)) {
        const day = new Date(key);
        await tx.sys_service_day.upsert({
          where: { serviceId_day: { serviceId: row.id, day } },
          create: { serviceId: row.id, day, checks: count.checks, failedChecks: count.failed, slowChecks: count.slow },
          update: { checks: { increment: count.checks }, failedChecks: { increment: count.failed }, slowChecks: { increment: count.slow } },
          select: { day: true },
        });
      }
      for (const outage of status.outages) await saveOutage(tx, row, service, outage);
      if (!status.error) {
        await tx.sys_incident.updateMany({ where: { serviceId: row.id, resolvedAt: null }, data: { resolvedAt: new Date(status.checkedAt) } });
      }
    }
  });
  for (const { key } of rows) {
    const status = services[key];
    if (!status) continue;
    status.unsaved = {};
    status.outages = status.outages.filter((outage) => !outage.resolvedAt);
  }
}

let memory: HealthSnapshot | null = null;

/** Another API process may have run the last checks, so the newer of the two copies counts. */
export async function getHealthSnapshot(): Promise<HealthSnapshot | null> {
  const saved = await redisService.get<HealthSnapshot>(STATE_KEY);
  if (saved && (!memory || saved.ranAt > memory.ranAt)) memory = saved;
  return memory;
}

// ---------------------------------------------------------------- running

async function runChecks(withOutside: boolean): Promise<void> {
  const before = await getHealthSnapshot();
  const due = HEALTH_SERVICES.filter((service) => withOutside || !service.outside);
  const [results, endpoints] = await Promise.all([Promise.all(due.map((service) => timed(service.check))), checkEndpoints()]);

  const at = new Date();
  const services = { ...before?.services };
  due.forEach((service, i) => {
    services[service.key] = nextStatus(services[service.key], results[i].result, results[i].ms, service.slowMs, at);
  });

  memory = { ranAt: at.toISOString(), outsideRanAt: withOutside ? at.toISOString() : (before?.outsideRanAt ?? null), services, endpoints };
  try {
    await saveHistory(services);
  } catch (error) {
    // Kept in the state and tried again on the next run.
    logger.warn("[health] history not saved", { error });
  }
  await redisService.set(STATE_KEY, memory, redisService.TTL.DAY);
}

let running: Promise<void> | null = null;

/** Call runAllChecks() in server-health.service.ts instead: it runs these and the server checks. */
export function runHealthChecks(withOutside = true): Promise<void> {
  running ??= runChecks(withOutside).finally(() => {
    running = null;
  });
  return running;
}

export async function cleanHealthHistory(): Promise<number> {
  const before = new Date(Date.now() - HISTORY_DAYS * 86_400_000);
  const [days, incidents] = await prisma.$transaction([
    prisma.sys_service_day.deleteMany({ where: { day: { lt: before } } }),
    prisma.sys_incident.deleteMany({ where: { resolvedAt: { lt: before } } }),
  ]);
  return days.count + incidents.count;
}
