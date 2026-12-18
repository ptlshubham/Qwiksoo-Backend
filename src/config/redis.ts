import { Redis, type RedisOptions } from "ioredis";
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
export const redis = new Redis({ ...base, maxRetriesPerRequest: 1, lazyConnect: true });

redis.on("ready", () => logger.info("[redis] connected"));
redis.on("error", (error: Error) => logger.error("[redis] connection error", { error: error.message }));

// BullMQ makes its own ioredis connections from these options; workers need maxRetriesPerRequest null.
export const queueConnection: RedisOptions = { ...base, maxRetriesPerRequest: null };

export const isRedisReady = (): boolean => redis.status === "ready";

export async function connectRedis(): Promise<void> {
  // The API still starts without Redis; the client keeps retrying in the background.
  await redis.connect().catch(() => undefined);
}

export async function disconnectRedis(): Promise<void> {
  await redis.quit().catch(() => undefined);
}
