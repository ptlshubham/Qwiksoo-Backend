import type { sys_health_status } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { env } from "../../../../config/env";
import { getServerServices, runAllChecks } from "../../../../services/health/server-health.service";
import { getEndpointRows, type EndpointRow, type EndpointWindow } from "../../../../services/monitoring/endpoint-stats.service";
import { getWorkers } from "../../../../services/monitoring/pm2.service";
import { getStorageMetrics, getSystemMetrics } from "../../../../services/monitoring/server-metrics.service";
import { NotFoundError } from "../../../../utils/api-errors";

export interface EndpointQuery {
  page: number;
  pageSize: number;
  window: EndpointWindow;
  sort: "errors" | "latency" | "calls";
  search?: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SLOT_MS = HOUR_MS / 2;
const SLOTS = DAY_MS / SLOT_MS;
const SLOW_MS = 2000;
const TOP_ROUTES = 10;
/** One a minute for a day, and a few from "Check now". */
const MAX_HISTORY = 1500;

// ---------------------------------------------------------------- API routes

function endpointStatus({ calls, count5xx, avgMs }: EndpointRow): sys_health_status {
  const failed = calls ? count5xx / calls : 0;
  if (calls >= 5 && failed >= 0.5) return "DOWN";
  return failed >= 0.1 || (calls >= 3 && avgMs > SLOW_MS) ? "DEGRADED" : "UP";
}

const presentEndpoint = (row: EndpointRow) => ({
  ...row,
  errorRate: row.calls ? Math.round((row.count5xx / row.calls) * 1000) / 10 : 0,
  status: endpointStatus(row),
});

const SORTS: Record<EndpointQuery["sort"], (a: EndpointRow, b: EndpointRow) => number> = {
  errors: (a, b) => b.count5xx - a.count5xx || b.calls - a.calls,
  latency: (a, b) => b.avgMs - a.avgMs,
  calls: (a, b) => b.calls - a.calls,
};

// Searched and sorted here: one row per route is a few hundred at most, and the average is not a column.
export async function listEndpoints({ window, sort, search, page, pageSize }: EndpointQuery) {
  const term = search?.toLowerCase();
  const name = (row: EndpointRow) => `${row.method} ${row.route ?? ""}`;
  const rows = (await getEndpointRows(window))
    .filter((row) => !term || name(row).toLowerCase().includes(term))
    .sort((a, b) => SORTS[sort](a, b) || name(a).localeCompare(name(b)));
  return { items: rows.slice((page - 1) * pageSize, page * pageSize).map(presentEndpoint), total: rows.length, page, pageSize };
}

// ---------------------------------------------------------------- services

interface Latest {
  serviceKey: string;
  status: sys_health_status;
  latencyMs: number | null;
  message: string | null;
  checkedAt: Date;
}

interface Slot {
  serviceKey: string;
  slot: number;
  up: number;
  degraded: number;
  down: number;
}

function slotStatus(slot: Slot | undefined): sys_health_status | null {
  if (!slot) return null;
  if (slot.down) return "DOWN";
  if (slot.degraded) return "DEGRADED";
  return slot.up ? "UP" : "NOT_CONFIGURED";
}

async function serviceStatuses() {
  const firstSlot = Math.floor(Date.now() / SLOT_MS) - SLOTS + 1;
  const since = new Date(firstSlot * SLOT_MS).toISOString();
  const [latest, slots] = await Promise.all([
    prisma.$queryRaw<Latest[]>`
      SELECT DISTINCT ON ("serviceKey") "serviceKey", "status", "latencyMs", "message", "checkedAt"
      FROM sys_health_check
      WHERE "checkedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY "serviceKey", "checkedAt" DESC`,
    prisma.$queryRaw<Slot[]>`
      SELECT "serviceKey",
             floor(EXTRACT(EPOCH FROM "checkedAt") * 1000 / ${SLOT_MS})::int AS "slot",
             count(*) FILTER (WHERE status = 'UP')::int AS "up",
             count(*) FILTER (WHERE status = 'DEGRADED')::int AS "degraded",
             count(*) FILTER (WHERE status = 'DOWN')::int AS "down"
      FROM sys_health_check
      WHERE "checkedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')
      GROUP BY 1, 2`,
  ]);

  return getServerServices().map((service) => {
    const last = latest.find((row) => row.serviceKey === service.key);
    const own = slots.filter((slot) => slot.serviceKey === service.key);
    const working = own.reduce((sum, slot) => sum + slot.up + slot.degraded, 0);
    const checks = working + own.reduce((sum, slot) => sum + slot.down, 0);
    return {
      ...service,
      status: last?.status ?? null,
      latencyMs: last?.latencyMs ?? null,
      message: last?.message ?? null,
      checkedAt: last?.checkedAt ?? null,
      // Rounded down, so one failed check never reads as 100%.
      uptimePercent: checks ? Math.floor((working / checks) * 1000) / 10 : null,
      timeline: Array.from({ length: SLOTS }, (_, i) => slotStatus(own.find((slot) => slot.slot === firstSlot + i))),
    };
  });
}

// ---------------------------------------------------------------- the page

export async function getOverview() {
  const [services, rows, system, storage, workers] = await Promise.all([
    serviceStatuses(),
    getEndpointRows("15m"),
    getSystemMetrics(),
    getStorageMetrics(),
    getWorkers(),
  ]);
  const endpoints = rows.filter((row) => row.route).map(presentEndpoint);
  const failing = endpoints.filter((row) => row.status !== "UP").sort(SORTS.errors);
  const count = (status: sys_health_status) => services.filter((service) => service.status === status).length;
  // A nearly full disk or memory is a warning here: the server still works.
  const outage = services.some((s) => s.status === "DOWN" && (s.category !== "RESOURCE" || s.key === "pm2")) || failing.some((row) => row.status === "DOWN");
  const status: sys_health_status = outage ? "DOWN" : count("DOWN") || count("DEGRADED") || failing.length ? "DEGRADED" : "UP";
  const checkTimes = services.flatMap((service) => service.checkedAt?.getTime() ?? []);

  return {
    checkedAt: checkTimes.length ? new Date(Math.max(...checkTimes)) : null,
    summary: {
      status,
      up: count("UP"),
      degraded: count("DEGRADED"),
      down: count("DOWN"),
      notConfigured: count("NOT_CONFIGURED"),
      failingEndpoints: failing.length,
    },
    services,
    endpoints: {
      windowMinutes: 15,
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      errors: rows.reduce((sum, row) => sum + row.count5xx, 0),
      failing: failing.slice(0, TOP_ROUTES),
      slowest: endpoints.filter((row) => row.calls >= 3).sort(SORTS.latency).slice(0, TOP_ROUTES),
    },
    environment: env.NODE_ENV,
    system,
    storage,
    workers,
  };
}

export async function getServiceHistory(key: string) {
  const service = getServerServices().find((item) => item.key === key);
  if (!service) throw new NotFoundError("Service not found");
  const checks = await prisma.sys_health_check.findMany({
    where: { serviceKey: key, checkedAt: { gte: new Date(Date.now() - DAY_MS) } },
    orderBy: { checkedAt: "desc" },
    take: MAX_HISTORY,
    select: { status: true, latencyMs: true, message: true, checkedAt: true },
  });
  return { service, checks };
}

export async function checkNow() {
  await runAllChecks();
  return getOverview();
}
