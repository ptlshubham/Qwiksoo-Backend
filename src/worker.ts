// The background jobs as their own process, so slow work never makes the API slow.
import { connectPrisma, disconnectPrisma } from "./config/dbPrisma";
import { connectRedis, disconnectRedis } from "./config/redis";
import { startHealthChecks } from "./cron/health-checks.cron";
import { captureFatal, installErrorCapture } from "./services/error-log/error-store.service";
import { startWorkers } from "./services/queue/worker.service";
import { closeSockets, openSockets } from "./services/socket/socket.service";
import { logger } from "./utils/logger";

installErrorCapture("WORKER");

process.on("unhandledRejection", (reason) => void captureFatal("Unhandled promise rejection", reason, "UNCAUGHT"));
process.on("uncaughtException", (error) => void captureFatal("Uncaught exception", error, "UNCAUGHT").finally(() => process.exit(1)));

async function main(): Promise<void> {
  await connectPrisma();
  await connectRedis();
  // Only to send live updates; this process takes no connections.
  openSockets();
  const stop = startWorkers();
  startHealthChecks("worker");

  const shutdown = (signal: string) => {
    logger.info(`${signal} received - finishing the running jobs`);
    void stop()
      .then(closeSockets)
      .then(() => Promise.all([disconnectPrisma(), disconnectRedis()]))
      .finally(() => process.exit(0));
    // A job cut off here is picked up again by the next worker.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => captureFatal("Worker failed to start", error, "STARTUP").finally(() => process.exit(1)));
