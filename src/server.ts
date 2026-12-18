import { env } from "./config/env";
import app from "./app";
import { connectPrisma, disconnectPrisma } from "./config/dbPrisma";
import { connectRedis, disconnectRedis } from "./config/redis";
import { refreshIntegrations } from "./services/integrations/integration.service";
import { refreshEmailTemplates } from "./services/mail/email-template.service";
import { ensureLocalStorage } from "./services/storage/storage.service";
import { logger } from "./utils/logger";

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", { error: reason });
});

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

  const server = app.listen(env.PORT, () => {
    logger.info(`Qwiksoo API listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  const shutdown = (signal: string) => {
    logger.info(`${signal} received - shutting down`);
    server.close(() => {
      void Promise.all([disconnectPrisma(), disconnectRedis()]).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => {
  logger.error("Server failed to start", { error });
  process.exit(1);
});
