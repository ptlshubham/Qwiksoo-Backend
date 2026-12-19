// Counts every request (System > Monitoring > Performance). Counted in memory, added to Redis every few
// seconds, so a restart keeps the history and several API processes add up.
import * as redisService from "../redis/redis.service";

export type MetricRange = "1h" | "24h" | "7d";
type Unit = "5m" | "1h" | "1d";

interface RouteCount {
  calls: number;
  ms: number;
  errors: number;
}

const FLUSH_MS = 10_000;
const MINUTE_MS = 60_000;

// Every request is added to one hash per unit, so each range reads only a few of them.
const TTL_SECONDS: Record<Unit, number> = { "5m": 2 * 3_600, "1h": 26 * 3_600, "1d": 8 * 86_400 };
const RANGES: Record<MetricRange, { unit: Unit; points: number }> = {
  "1h": { unit: "5m", points: 12 },
  "24h": { unit: "1h", points: 24 },
  "7d": { unit: "1d", points: 7 },
};

// Upper ends of the response time steps p50 and p95 are read from; the last step has no end.
const STEPS_MS = [10, 25, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10_000];

let pending: Record<string, number> = {};

const add = (field: string, amount: number) => {
  pending[field] = (pending[field] ?? 0) + amount;
};

/** `route` is the pattern ("GET /superAdmin/team/roles/:id"), never the real URL. null when no route matched. */
export function recordRequest(route: string | null, durationMs: number, failed: boolean): void {
  const ms = Math.round(durationMs);
  const step = STEPS_MS.findIndex((end) => ms <= end);
  add("calls", 1);
  add("ms", ms);
  add(`step:${step === -1 ? STEPS_MS.length : step}`, 1);
  if (failed) add("errors", 1);

  if (!route) return;
  add(`route:${route}|calls`, 1);
  add(`route:${route}|ms`, ms);
  if (failed) add(`route:${route}|errors`, 1);
}

/** In server time, so "a day" starts at midnight and an hour on the hour. */
function bucketStart(unit: Unit, back = 0): Date {
  const at = new Date();
  if (unit === "5m") at.setMinutes((Math.floor(at.getMinutes() / 5) - back) * 5, 0, 0);
  else if (unit === "1h") at.setHours(at.getHours() - back, 0, 0, 0);
  else {
    at.setHours(0, 0, 0, 0);
    at.setDate(at.getDate() - back);
  }
  return at;
}

const bucketKey = (unit: Unit, start: Date) => `request-metrics:${unit}:${start.getTime()}`;

export async function flushRequestMetrics(): Promise<void> {
  const batch = pending;
  if (!batch.calls) return;
  pending = {};
  const hashes = (Object.keys(TTL_SECONDS) as Unit[]).map((unit) => ({ key: bucketKey(unit, bucketStart(unit)), ttlSeconds: TTL_SECONDS[unit] }));
  // Redis is down: keep the numbers for the next try.
  if (!(await redisService.incrementFields(hashes, batch))) for (const [field, amount] of Object.entries(batch)) add(field, amount);
}

export function startRequestMetrics(): void {
  setInterval(() => void flushRequestMetrics(), FLUSH_MS).unref();
}

/** The time that `share` of the requests stayed under, read between the ends of its step. */
function percentile(steps: number[], share: number): number {
  const target = steps.reduce((sum, n) => sum + n, 0) * share;
  let seen = 0;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i] && seen + steps[i] >= target) {
      const from = i ? STEPS_MS[i - 1] : 0;
      const to = STEPS_MS[i] ?? from;
      return Math.round(from + ((target - seen) / steps[i]) * (to - from));
    }
    seen += steps[i];
  }
  return 0;
}

function summary(hashes: Record<string, string>[], minutes: number) {
  const total = (field: string) => hashes.reduce((sum, hash) => sum + Number(hash[field] ?? 0), 0);
  const calls = total("calls");
  const steps = Array.from({ length: STEPS_MS.length + 1 }, (_, i) => total(`step:${i}`));
  return {
    requests: calls,
    perMinute: Math.round((calls / Math.max(1, minutes)) * 10) / 10,
    avgMs: calls ? Math.round(total("ms") / calls) : 0,
    p50: percentile(steps, 0.5),
    p95: percentile(steps, 0.95),
    errorRate: calls ? Math.round((total("errors") / calls) * 10_000) / 100 : 0,
  };
}

function routeTotals(hashes: Record<string, string>[]) {
  const routes = new Map<string, RouteCount>();
  for (const hash of hashes) {
    for (const [field, amount] of Object.entries(hash)) {
      if (!field.startsWith("route:")) continue;
      const split = field.lastIndexOf("|");
      const name = field.slice("route:".length, split);
      const route = routes.get(name) ?? { calls: 0, ms: 0, errors: 0 };
      route[field.slice(split + 1) as keyof RouteCount] += Number(amount);
      routes.set(name, route);
    }
  }
  return [...routes].map(([name, { calls, ms, errors }]) => {
    const space = name.indexOf(" ");
    return { method: name.slice(0, space), path: name.slice(space + 1), calls, avgMs: Math.round(ms / calls), errors };
  });
}

export async function getRequestMetrics(range: MetricRange) {
  await flushRequestMetrics();
  const { unit, points } = RANGES[range];
  const starts = Array.from({ length: points }, (_, i) => bucketStart(unit, points - 1 - i));
  const hashes = await redisService.getFields(starts.map((start) => bucketKey(unit, start)));

  const now = Date.now();
  const minutesFrom = (index: number) => (now - starts[index].getTime()) / MINUTE_MS;
  const buckets = hashes.map((hash, i) => {
    const end = starts[i + 1]?.getTime() ?? now;
    return { at: starts[i].toISOString(), ...summary([hash], (end - starts[i].getTime()) / MINUTE_MS) };
  });
  const first = hashes.findIndex((hash) => hash.calls);
  return {
    range,
    totals: summary(hashes, first === -1 ? 0 : minutesFrom(first)),
    buckets,
    endpoints: routeTotals(hashes).sort((a, b) => b.avgMs - a.avgMs),
  };
}
