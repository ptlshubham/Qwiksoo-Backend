// EDIT ONLY TO: add a universal function that works for any key (callers pass the key and TTL).
// DO NOT: add feature logic, one-feature helpers or fixed keys here, or use Redis anywhere else.
// Rules and examples: docs/redis/REDIS_SERVICE.md
import { isRedisReady, redis } from "../../config/redis";
import { logger } from "../../utils/logger";

// Added to every key so the app's keys never clash with anything else in the same Redis.
const PREFIX = "qwiksoo:";

export const TTL = {
  MINUTE: 60,
  FIVE_MINUTES: 300,
  HOUR: 3_600,
  DAY: 86_400,
} as const;

const fullKey = (key: string): string => `${PREFIX}${key}`;

// Logs the key's first segment only ("otp" of "otp:9876543210"); the rest can be a phone or email.
function failed(action: string, key: string, error: unknown): void {
  logger.warn(`[redis] ${action} failed`, { key: key.split(":")[0], error: (error as Error).message });
}

// ---------- Functions: never throw; while Redis is down reads miss and writes return false ----------

export async function get<T>(key: string): Promise<T | null> {
  if (!isRedisReady()) return null;
  try {
    const raw = await redis.get(fullKey(key));
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch (error) {
    failed("get", key, error);
    return null;
  }
}

// Leave ttlSeconds out only for data that is rewritten on every change and reloadable from the database.
export async function set<T>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    if (ttlSeconds === undefined) await redis.set(fullKey(key), JSON.stringify(value));
    else await redis.set(fullKey(key), JSON.stringify(value), "EX", ttlSeconds);
    return true;
  } catch (error) {
    failed("set", key, error);
    return false;
  }
}

// Sets only if the key is free; use as a short lock so one caller wins a race.
export async function setIfNotExists<T>(key: string, value: T, ttlSeconds: number): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    return (await redis.set(fullKey(key), JSON.stringify(value), "EX", ttlSeconds, "NX")) === "OK";
  } catch (error) {
    failed("setIfNotExists", key, error);
    return false;
  }
}

// Returns the cached value, or loads it, caches it and returns it. Falls back to the loader when Redis is down.
export async function getOrSet<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  const cached = await get<T>(key);
  if (cached !== null) return cached;
  const value = await load();
  await set(key, value, ttlSeconds);
  return value;
}

export async function del(key: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    await redis.del(fullKey(key));
    return true;
  } catch (error) {
    failed("del", key, error);
    return false;
  }
}

export async function exists(key: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    return (await redis.exists(fullKey(key))) === 1;
  } catch (error) {
    failed("exists", key, error);
    return false;
  }
}

// Counter that starts its TTL on the first hit (attempt limits, quotas). Returns null when Redis is down.
export async function increment(key: string, ttlSeconds: number): Promise<number | null> {
  if (!isRedisReady()) return null;
  try {
    const k = fullKey(key);
    const [[, count]] = (await redis.multi().incr(k).expire(k, ttlSeconds, "NX").exec()) as [[Error | null, number]];
    return count;
  } catch (error) {
    failed("increment", key, error);
    return null;
  }
}

// Seconds left: -1 no expiry, -2 missing or Redis down.
export async function ttl(key: string): Promise<number> {
  if (!isRedisReady()) return -2;
  try {
    return await redis.ttl(fullKey(key));
  } catch (error) {
    failed("ttl", key, error);
    return -2;
  }
}

// Deletes every key starting with prefix, e.g. "otp:". Uses SCAN, never KEYS, so it does not block Redis.
export async function deleteByPrefix(prefix: string): Promise<number> {
  if (!isRedisReady() || !prefix) return 0;
  // Escape glob characters so a prefix can never widen into a wildcard.
  const match = `${fullKey(prefix).replace(/[*?[\]\\]/g, "\\$&")}*`;
  let deleted = 0;
  try {
    for await (const keys of redis.scanStream({ match, count: 200 }) as AsyncIterable<string[]>) {
      if (keys.length) deleted += await redis.unlink(...keys);
    }
  } catch (error) {
    failed("deleteByPrefix", prefix, error);
  }
  return deleted;
}
