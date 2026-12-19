// The socket server as its own process, so API load and API restarts don't touch open connections.
import { connectPrisma, disconnectPrisma } from "./config/dbPrisma";
import { connectRedis, disconnectRedis } from "./config/redis";
import { captureFatal, installErrorCapture } from "./services/error-log/error-store.service";
import { startSocketListener } from "./services/socket/socket-listener";
import { logger } from "./utils/logger";

installErrorCapture();

process.on("unhandledRejection", (reason) => void captureFatal("Unhandled promise rejection", reason, "UNCAUGHT"));
process.on("uncaughtException", (error) => void captureFatal("Uncaught exception", error, "UNCAUGHT").finally(() => process.exit(1)));

async function main(): Promise<void> {
  await connectPrisma();
  await connectRedis();
  const stop = await startSocketListener();

  const shutdown = (signal: string) => {
    logger.info(`${signal} received - closing sockets`);
    void stop()
      .then(() => Promise.all([disconnectPrisma(), disconnectRedis()]))
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => captureFatal("Socket server failed to start", error, "STARTUP").finally(() => process.exit(1)));
