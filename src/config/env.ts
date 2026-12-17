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

    JWT_SECRET: secret("JWT_SECRET"),
    JWT_SECRET_PREVIOUS: secret("JWT_SECRET_PREVIOUS").optional(),
    PLATFORM_JWT_SECRET: secret("PLATFORM_JWT_SECRET"),

    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    PLATFORM_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(43_200).default(28_800),

    CORS_ORIGINS: originList,
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),

    TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
    CAPTCHA_ENFORCE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),

    LOG_LEVEL: z.enum(["error", "warn", "info", "debug", "silent"]).default("info"),
  })
  .superRefine((value, ctx) => {
    const secrets = [value.JWT_SECRET, value.JWT_SECRET_PREVIOUS].filter(Boolean);
    if (secrets.includes(value.PLATFORM_JWT_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: ["PLATFORM_JWT_SECRET"],
        message: "PLATFORM_JWT_SECRET must differ from JWT_SECRET and JWT_SECRET_PREVIOUS",
      });
    }
    if (value.NODE_ENV === "production" && value.CORS_ORIGINS.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["CORS_ORIGINS"],
        message: "CORS_ORIGINS is required in production",
      });
    }
  });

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
