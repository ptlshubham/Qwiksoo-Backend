import winston from "winston";

/**
 * Application logger. Use this, never console.* (check:code-rules fails the build on console).
 *
 * Any field whose key looks like a credential is replaced with "[REDACTED]" before it is
 * written, at any depth. This is a safety net, not permission: still never pass a token,
 * password, API key, full request body or personal data to the logger.
 *
 * Reads LOG_LEVEL / NODE_ENV straight from process.env (not config/env.ts) so the check
 * scripts can use code that logs without a full environment.
 */

const SENSITIVE_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|otp|captcha/i;
const MAX_DEPTH = 6;

function redact(value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value instanceof Date) return value;

  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(inner, depth + 1);
  }
  return out;
}

const redactSensitive = winston.format((info) => {
  const fields = info as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key === "level" || key === "message" || key === "timestamp") continue;
    fields[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(fields[key], 0);
  }
  return info;
});

const level = process.env.LOG_LEVEL ?? "info";
const isDevelopment = (process.env.NODE_ENV ?? "development") === "development";

const developmentFormat = winston.format.printf(({ level: lvl, message, timestamp, ...meta }) => {
  const rest = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";
  return `${timestamp} ${lvl} ${message}${rest}`;
});

export const logger = winston.createLogger({
  level: level === "silent" ? "error" : level,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    redactSensitive(),
    isDevelopment ? winston.format.combine(winston.format.colorize(), developmentFormat) : winston.format.json()
  ),
  transports: [new winston.transports.Console({ silent: level === "silent" })],
});

export default logger;
