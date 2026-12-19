import cron from "node-cron";
import { runScheduledChecks } from "../services/health/server-health.service";
import { logger } from "../utils/logger";

/**
 * Every minute. Not a queue job: queues live in Redis, so they could never notice that Redis is down.
 * The API and the worker both run it and a lock lets one of them check, so an API that is down is seen too.
 */
export function startHealthChecks(from: "api" | "worker"): void {
  const checkNow = () => runScheduledChecks(from === "api").catch((error: unknown) => logger.error("[health] checks failed", { error }));
  // The worker waits for the first minute: at a server start the API may not be up yet.
  if (from === "api") void checkNow();
  cron.schedule("* * * * *", checkNow);
}
