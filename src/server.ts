import { env } from "./config/env";
import app from "./app";
import { connectPrisma, disconnectPrisma } from "./config/dbPrisma";
import { connectRedis, disconnectRedis } from "./config/redis";
import { startHealthChecks } from "./cron/health-checks.cron";
import { captureFatal, installErrorCapture } from "./services/error-log/error-store.service";
import { refreshIntegrations } from "./services/integrations/integration.service";
import { refreshEmailTemplates } from "./services/mail/email-template.service";
import { flushEndpointStats, startEndpointStats } from "./services/monitoring/endpoint-stats.service";
import { startEventLoopStats } from "./services/monitoring/event-loop.service";
import { flushRequestMetrics, startRequestMetrics } from "./services/monitoring/request-metrics.service";
import { startWorkers } from "./services/queue/worker.service";
import { startSocketListener } from "./services/socket/socket-listener";
import { closeSockets, openSockets } from "./services/socket/socket.service";
import { ensureLocalStorage } from "./services/storage/storage.service";
import { logger } from "./utils/logger";

installErrorCapture();

process.on("unhandledRejection", (reason) => void captureFatal("Unhandled promise rejection", reason, "UNCAUGHT"));

// After one of these nothing in memory can be trusted, so pm2 starts a fresh process.
process.on("uncaughtException", (error) => void captureFatal("Uncaught exception", error, "UNCAUGHT").finally(() => process.exit(1)));

async function main(): Promise<void> {
  await connectPrisma();
  await connectRedis();
  await ensureLocalStorage();
  // Loads the integrations in use into Redis. A failure only logs: the first read retries it.
  await refreshIntegrations().catch((error: unknown) => logger.warn("[integrations] not loaded at start", { error }));
  await refreshEmailTemplates().catch((error: unknown) => logger.warn("[email-templates] not loaded at start", { error }));

  if (env.NODE_ENV !== "development" && !env.TURNSTILE_SECRET_KEY && !env.CAPTCHA_ENFORCE) {
    logger.warn("[captcha] TURNSTILE_SECRET_KEY is not set - sign-in has no CAPTCHA, only rate limits");
  }

  openSockets();
  let stopSockets = closeSockets;
  if (env.SOCKET_IN_API) {
    // The API works without live updates, so a taken port is logged and not fatal.
    stopSockets = await startSocketListener().catch((error: unknown) => {
      logger.error("Socket server failed to start", { error });
      return closeSockets;
    });
  }

  const stopWorkers = env.WORKER_IN_API ? startWorkers() : undefined;

  startRequestMetrics();
  startEndpointStats();
  startEventLoopStats();

  const server = app.listen(env.PORT, (error?: Error) => {
    // Express 5 passes a listen failure (the port is taken) here.
    if (error) {
      void captureFatal("Server failed to start", error, "STARTUP").finally(() => process.exit(1));
      return;
    }
    logger.info(`Qwiksoo API listening on port ${env.PORT} (${env.NODE_ENV})`);
    // Only now: one of the checks calls this server.
    startHealthChecks("api");
  });

  const shutdown = (signal: string) => {
    logger.info(`${signal} received - shutting down`);
    const socketsClosed = stopSockets();
    const workersClosed = stopWorkers?.();
    server.close(() => {
      void Promise.all([flushRequestMetrics(), flushEndpointStats(), socketsClosed, workersClosed])
        .then(() => Promise.all([disconnectPrisma(), disconnectRedis()]))
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => captureFatal("Server failed to start", error, "STARTUP").finally(() => process.exit(1)));
