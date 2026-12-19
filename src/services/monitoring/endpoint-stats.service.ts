// Calls, errors and speed per API route (System > Monitoring > Server health). Counted in memory and
// added to sys_endpoint_stat every minute, so a restart keeps them and several API processes add up.
import { Prisma } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import { logger } from "../../utils/logger";

export type EndpointWindow = "15m" | "1h" | "24h";

interface Counts {
  bucket: number;
  method: string;
  route: string;
  calls: number;
  count4xx: number;
  count5xx: number;
  totalMs: number;
  maxMs: number;
  lastErrorAt: number | null;
}

export interface EndpointRow {
  method: string;
  /** null: the request ended before any route, e.g. an unknown path or a sign-in that has run out. */
  route: string | null;
  calls: number;
  count4xx: number;
  count5xx: number;
  avgMs: number;
  maxMs: number;
  lastErrorAt: Date | null;
}

const MINUTE_MS = 60_000;
const BUCKET_MS = 5 * MINUTE_MS;
const KEPT_MS = 25 * 60 * MINUTE_MS;
const WINDOW_MS: Record<EndpointWindow, number> = { "15m": 15 * MINUTE_MS, "1h": 60 * MINUTE_MS, "24h": 24 * 60 * MINUTE_MS };
const NO_ROUTE = "(no route)";
const ROWS_PER_INSERT = 500;
/** Only reached when the database is down for a long time. */
const MAX_PENDING = 5000;

let pending = new Map<string, Counts>();

function addCounts(counts: Counts): void {
  const key = `${counts.bucket} ${counts.method} ${counts.route}`;
  const before = pending.get(key);
  if (!before) {
    if (pending.size < MAX_PENDING) pending.set(key, counts);
    return;
  }
  before.calls += counts.calls;
  before.count4xx += counts.count4xx;
  before.count5xx += counts.count5xx;
  before.totalMs += counts.totalMs;
  before.maxMs = Math.max(before.maxMs, counts.maxMs);
  before.lastErrorAt = Math.max(before.lastErrorAt ?? 0, counts.lastErrorAt ?? 0) || null;
}

export function recordEndpoint(method: string, route: string | null, durationMs: number, status: number): void {
  const now = Date.now();
  const ms = Math.round(durationMs);
  addCounts({
    bucket: Math.floor(now / BUCKET_MS) * BUCKET_MS,
    method: method.slice(0, 10),
    route: (route ?? NO_ROUTE).slice(0, 300),
    calls: 1,
    count4xx: status >= 400 && status < 500 ? 1 : 0,
    count5xx: status >= 500 ? 1 : 0,
    totalMs: ms,
    maxMs: ms,
    lastErrorAt: status >= 500 ? now : null,
  });
}

/** Prisma keeps dates as UTC without a zone; a plain Date in raw SQL would follow the session's zone. */
const utc = (ms: number | null) => (ms === null ? Prisma.sql`NULL::timestamp` : Prisma.sql`(${new Date(ms).toISOString()}::timestamptz AT TIME ZONE 'UTC')`);

// Raw, because upsert() can't keep the larger of two numbers.
function saveCounts(batch: Counts[]) {
  const rows = batch.map(
    (c) => Prisma.sql`(${utc(c.bucket)}, ${c.method}, ${c.route}, ${c.calls}, ${c.count4xx}, ${c.count5xx}, ${BigInt(c.totalMs)}, ${c.maxMs}, ${utc(c.lastErrorAt)})`
  );
  return prisma.$executeRaw`
    INSERT INTO sys_endpoint_stat AS old ("bucketStart", "method", "route", "calls", "count4xx", "count5xx", "totalMs", "maxMs", "lastErrorAt")
    VALUES ${Prisma.join(rows)}
    ON CONFLICT ("bucketStart", "method", "route") DO UPDATE SET
      "calls" = old."calls" + EXCLUDED."calls",
      "count4xx" = old."count4xx" + EXCLUDED."count4xx",
      "count5xx" = old."count5xx" + EXCLUDED."count5xx",
      "totalMs" = old."totalMs" + EXCLUDED."totalMs",
      "maxMs" = GREATEST(old."maxMs", EXCLUDED."maxMs"),
      "lastErrorAt" = GREATEST(old."lastErrorAt", EXCLUDED."lastErrorAt")`;
}

async function flush(): Promise<void> {
  const batch = [...pending.values()];
  pending = new Map();
  while (batch.length) {
    try {
      await saveCounts(batch.slice(0, ROWS_PER_INSERT));
      batch.splice(0, ROWS_PER_INSERT);
    } catch (error) {
      // The database is down: keep the numbers for the next try.
      logger.warn("[endpoint-stats] not saved", { error });
      batch.forEach(addCounts);
      return;
    }
  }
}

let flushing: Promise<void> = Promise.resolve();

/** One at a time, so a reader waits until the numbers on their way are saved. */
export function flushEndpointStats(): Promise<void> {
  flushing = flushing.then(flush);
  return flushing;
}

export function startEndpointStats(): void {
  setInterval(() => void flushEndpointStats(), MINUTE_MS).unref();
}

/** One row per route called in the window, so never more than the API has routes. */
export async function getEndpointRows(window: EndpointWindow): Promise<EndpointRow[]> {
  await flushEndpointStats();
  const from = Math.floor((Date.now() - WINDOW_MS[window]) / BUCKET_MS) * BUCKET_MS;
  const groups = await prisma.sys_endpoint_stat.groupBy({
    by: ["method", "route"],
    where: { bucketStart: { gte: new Date(from) } },
    _sum: { calls: true, count4xx: true, count5xx: true, totalMs: true },
    _max: { maxMs: true, lastErrorAt: true },
  });
  return groups.map(({ method, route, _sum, _max }) => {
    const calls = _sum.calls ?? 0;
    return {
      method,
      route: route === NO_ROUTE ? null : route,
      calls,
      count4xx: _sum.count4xx ?? 0,
      count5xx: _sum.count5xx ?? 0,
      avgMs: calls ? Math.round(Number(_sum.totalMs ?? 0) / calls) : 0,
      maxMs: _max.maxMs ?? 0,
      lastErrorAt: _max.lastErrorAt,
    };
  });
}

export async function cleanEndpointStats(): Promise<number> {
  return (await prisma.sys_endpoint_stat.deleteMany({ where: { bucketStart: { lt: new Date(Date.now() - KEPT_MS) } } })).count;
}
