// The API's own event loop delay. Kept in Redis, because the health checks can run in the worker.
import { monitorEventLoopDelay } from "perf_hooks";
import * as redisService from "../redis/redis.service";

const KEY = "api:event-loop";
const SAVE_MS = 30_000;
const KEPT_SECONDS = 150;

export function startEventLoopStats(): void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  setInterval(() => {
    const ms = Math.round(delay.percentile(99) / 1e6);
    delay.reset();
    void redisService.set(KEY, ms, KEPT_SECONDS);
  }, SAVE_MS).unref();
}

/** p99 in milliseconds, or null when no API has reported lately. */
export const getEventLoopDelay = () => redisService.get<number>(KEY);
