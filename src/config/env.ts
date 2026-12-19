import "dotenv/config";
import { z } from "zod";

/**
 * The only place that reads process.env for application config. Everything else imports
 * `env` from here, so a missing or weak value stops the server at boot instead of
 * surfacing as a 500 (or a forgeable token) at runtime.
 *
 * Adding a variable: add it here and to .env.example, and call it out in the PR.
 */

const secret = (name: string) =>
  z.string({ error: `${name} is required` }).min(32, `${name} must be at least 32 characters`);

const originList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  )
  .refine(
    (origins) => origins.every((origin) => /^https?:\/\/[^/\s]+$/.test(origin)),
    "CORS_ORIGINS must be a comma-separated list of origins like https://app.example.com (no path, no trailing slash)"
  );

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string({ error: "DATABASE_URL is required" }).min(1, "DATABASE_URL is required"),

    PLATFORM_JWT_SECRET: secret("PLATFORM_JWT_SECRET"),
    // Encrypts two-step (TOTP) secrets at rest. Changing it turns off everyone's two-step.
    TWO_FACTOR_KEY: secret("TWO_FACTOR_KEY").optional(),

    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    PLATFORM_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(43_200).default(28_800),

    CORS_ORIGINS: originList,
    // Base URL of the admin portal, for links in emails (invites).
    ADMIN_PORTAL_URL: z.url().default("http://localhost:4200").transform((url) => url.replace(/\/+$/, "")),
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),

    // Uploaded files: "local" keeps them on this server's disk, "r2" in the storage integration in use.
    FILE_STORAGE: z.enum(["local", "r2"]).default("local"),
    UPLOAD_DIR: z.string().min(1).default("public"),
    // Public base URL of this API, for links to locally stored files.
    API_PUBLIC_URL: z.url().default("http://localhost:4000").transform((url) => url.replace(/\/+$/, "")),

    TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
    CAPTCHA_ENFORCE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),

    REDIS_HOST: z.string().min(1).default("localhost"),
    REDIS_PORT: z.coerce.number().int().positive().default(6379),
    REDIS_PASSWORD: z.string().min(1).optional(),
    REDIS_DB: z.coerce.number().int().min(0).max(15).default(0),

    SOCKET_PORT: z.coerce.number().int().positive().default(4001),
    // Runs the socket server inside the API. On in development; elsewhere use `npm run start:socket`.
    SOCKET_IN_API: z.enum(["true", "false"]).optional(),
    // A Redis only for sockets. Unset = the one above.
    SOCKET_REDIS_HOST: z.string().min(1).optional(),
    SOCKET_REDIS_PORT: z.coerce.number().int().positive().default(6379),
    SOCKET_REDIS_PASSWORD: z.string().min(1).optional(),

    // Runs the background jobs inside the API. On in development; elsewhere use `npm run start:worker`.
    WORKER_IN_API: z.enum(["true", "false"]).optional(),
    // The queues a worker process takes, e.g. "email,backup". Empty = all of them.
    WORKER_QUEUES: z
      .string()
      .default("")
      .transform((value) => value.split(",").map((name) => name.trim()).filter(Boolean)),
    // Where the health checks call the API. Unset = this server; in another container e.g. http://api:4000.
    API_INTERNAL_URL: z.url().optional(),

    // Encrypts the nightly database backup; without it there is none. A lost key makes every backup useless.
    BACKUP_KEY: secret("BACKUP_KEY").optional(),
    BACKUP_DIR: z.string().min(1).default("backups"),
    BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
    PG_DUMP_PATH: z.string().min(1).default("pg_dump"),

    LOG_LEVEL: z.enum(["error", "warn", "info", "debug", "silent"]).default("info"),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== "development" && value.NODE_ENV !== "test" && !value.TWO_FACTOR_KEY) {
      ctx.addIssue({ code: "custom", path: ["TWO_FACTOR_KEY"], message: "TWO_FACTOR_KEY is required outside development" });
    }
    if (value.NODE_ENV === "production" && value.ADMIN_PORTAL_URL.startsWith("http://localhost")) {
      ctx.addIssue({
        code: "custom",
        path: ["ADMIN_PORTAL_URL"],
        message: "ADMIN_PORTAL_URL must be the real portal URL in production",
      });
    }
    if (value.NODE_ENV === "production" && value.FILE_STORAGE === "local" && value.API_PUBLIC_URL.startsWith("http://localhost")) {
      ctx.addIssue({
        code: "custom",
        path: ["API_PUBLIC_URL"],
        message: "API_PUBLIC_URL must be the real API URL in production when FILE_STORAGE is local",
      });
    }
    if (value.NODE_ENV === "production" && value.CORS_ORIGINS.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["CORS_ORIGINS"],
        message: "CORS_ORIGINS is required in production",
      });
    }
  })
  .transform((value) => ({
    ...value,
    SOCKET_IN_API: value.SOCKET_IN_API ? value.SOCKET_IN_API === "true" : value.NODE_ENV === "development",
    WORKER_IN_API: value.WORKER_IN_API ? value.WORKER_IN_API === "true" : value.NODE_ENV === "development",
    API_INTERNAL_URL: (value.API_INTERNAL_URL ?? `http://127.0.0.1:${value.PORT}`).replace(/\/+$/, ""),
  }));

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // Variable names and rules only - never the values.
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.map(String).join(".")}: ${issue.message}`)
    .join("\n");
  process.stderr.write(`\nInvalid environment configuration:\n${problems}\n\nSee .env.example.\n\n`);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
