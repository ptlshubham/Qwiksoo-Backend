import type { RedisOptions } from "bullmq";
import { Redis } from "ioredis";
import { env } from "./env";
import { logger } from "../utils/logger";

const base = {
  host: env.REDIS_HOST,
  port: env.REDIS_PORT,
  password: env.REDIS_PASSWORD,
  db: env.REDIS_DB,
  // Never give up: a client that stops retrying stays dead until the API restarts.
  retryStrategy: (times: number) => Math.min(times * 200, 5000),
};

// App cache client. Calls fail fast while Redis is down, so callers must tolerate a miss.
// commandTimeout: a command already sent when the connection drops would otherwise wait until Redis is back.
export const redis = new Redis({ ...base, maxRetriesPerRequest: 1, commandTimeout: 3000, lazyConnect: true });

redis.on("ready", () => logger.info("[redis] connected"));
redis.on("error", (error: Error) => logger.error("[redis] connection error", { error }));

// BullMQ makes its own ioredis connections from these options; workers need maxRetriesPerRequest null.
export const queueConnection: RedisOptions = { ...base, maxRetriesPerRequest: null };

/** In front of every BullMQ key, so another app on the same Redis can have a queue with the same name. */
export const QUEUE_PREFIX = "qwiksoo:queue";

let socketRedis: { pub: Redis; sub: Redis } | null = null;

/** Two connections for the socket messages: a subscribed one can do nothing else. */
export function openSocketRedis(): { pub: Redis; sub: Redis } {
  if (socketRedis) return socketRedis;
  const server = env.SOCKET_REDIS_HOST
    ? { host: env.SOCKET_REDIS_HOST, port: env.SOCKET_REDIS_PORT, password: env.SOCKET_REDIS_PASSWORD, db: 0 }
    : {};
  // No offline queue: an old "something changed" is worth nothing once Redis is back.
  const pub = new Redis({ ...base, ...server, maxRetriesPerRequest: 1, commandTimeout: 3000, enableOfflineQueue: false });
  const sub = new Redis({ ...base, ...server, maxRetriesPerRequest: null });
  for (const client of [pub, sub]) client.on("error", (error: Error) => logger.warn("[socket] redis connection error", { error }));
  socketRedis = { pub, sub };
  return socketRedis;
}

export function closeSocketRedis(): void {
  socketRedis?.pub.disconnect();
  socketRedis?.sub.disconnect();
  socketRedis = null;
}

export const isRedisReady = (): boolean => redis.status === "ready";

export async function connectRedis(): Promise<void> {
  // The API still starts without Redis; the client keeps retrying in the background.
  await redis.connect().catch(() => undefined);
}

export async function disconnectRedis(): Promise<void> {
  await redis.quit().catch(() => undefined);
}
