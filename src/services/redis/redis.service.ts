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
  return (await incrementWindow(key, ttlSeconds))?.count ?? null;
}

// The same, with the milliseconds left until the counter starts again.
export async function incrementWindow(key: string, ttlSeconds: number): Promise<{ count: number; msLeft: number } | null> {
  if (!isRedisReady()) return null;
  try {
    const k = fullKey(key);
    const [[, count], , [, msLeft]] = (await redis.multi().incr(k).expire(k, ttlSeconds, "NX").pttl(k).exec()) as [Error | null, number][];
    return { count, msLeft };
  } catch (error) {
    failed("incrementWindow", key, error);
    return null;
  }
}

// Takes one off a counter and deletes it at 0. In one step, so a count added at the same moment is never lost.
const DECREMENT = "if redis.call('EXISTS', KEYS[1]) == 1 and redis.call('DECR', KEYS[1]) <= 0 then redis.call('DEL', KEYS[1]) end";

export async function decrement(key: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    await redis.eval(DECREMENT, 1, fullKey(key));
    return true;
  } catch (error) {
    failed("decrement", key, error);
    return false;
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

// Adds whole numbers to the same fields of every hash, all in one step, and restarts each TTL.
export async function incrementFields(hashes: { key: string; ttlSeconds: number }[], fields: Record<string, number>): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    const batch = redis.multi();
    for (const { key, ttlSeconds } of hashes) {
      for (const [field, amount] of Object.entries(fields)) batch.hincrby(fullKey(key), field, amount);
      batch.expire(fullKey(key), ttlSeconds);
    }
    await batch.exec();
    return true;
  } catch (error) {
    failed("incrementFields", hashes[0]?.key ?? "", error);
    return false;
  }
}

// Every field of each hash, in the order of keys. A missing hash, or Redis down, is {}.
export async function getFields(keys: string[]): Promise<Record<string, string>[]> {
  if (!isRedisReady()) return keys.map(() => ({}));
  try {
    const batch = redis.pipeline();
    for (const key of keys) batch.hgetall(fullKey(key));
    return ((await batch.exec()) ?? []).map(([, fields]) => (fields ?? {}) as Record<string, string>);
  } catch (error) {
    failed("getFields", keys[0] ?? "", error);
    return keys.map(() => ({}));
  }
}

// One field of a hash, as JSON. Restarts the TTL of the whole hash. Read it back with getFields.
export async function setField<T>(key: string, field: string, value: T, ttlSeconds: number): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    await redis.multi().hset(fullKey(key), field, JSON.stringify(value)).expire(fullKey(key), ttlSeconds).exec();
    return true;
  } catch (error) {
    failed("setField", key, error);
    return false;
  }
}

export async function removeFields(key: string, fields: string[]): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    await redis.hdel(fullKey(key), ...fields);
    return true;
  } catch (error) {
    failed("removeFields", key, error);
    return false;
  }
}

// ---------- The server itself ----------

export async function ping(): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    return (await redis.ping()) === "PONG";
  } catch {
    return false;
  }
}

// What INFO reports (used_memory_human, connected_clients, ...) and the number of keys. null when Redis is down.
export async function serverInfo(): Promise<{ info: Record<string, string>; keys: number } | null> {
  if (!isRedisReady()) return null;
  try {
    const [text, keys] = await Promise.all([redis.info(), redis.dbsize()]);
    const rows = text.split("\r\n").filter((line) => line.includes(":"));
    return { info: Object.fromEntries(rows.map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)])), keys };
  } catch (error) {
    failed("serverInfo", "", error);
    return null;
  }
}
