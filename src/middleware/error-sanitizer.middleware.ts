import type { RequestHandler } from "express";
import { logger } from "../utils/logger";

/**
 * Safety net: strips internal detail out of every 5xx JSON body on its way out.
 *
 * The error handler already answers 500s with a generic message. This catches the cases that
 * do not go through it - a route that writes `res.status(500).json({ message: err.message })`
 * itself. In ZarklyX ~970 call sites did exactly that, and Prisma's message carried the query
 * and the absolute server path to the browser. One wrapper around res.json() stops every
 * present and future instance.
 *
 * Only status >= 500 is touched. A 4xx message is written by us for the user ("Email already
 * exists") and must survive.
 *
 * Active everywhere except local development, because staging is internet-facing too.
 * `npm run check:error-sanitizer` verifies it - keep it registered in app.ts before the routes.
 */

const GENERIC_MESSAGE = "Internal Server Error";

/** Keys that carry internals and are never returned on a 5xx. */
const UNSAFE_KEYS = ["error", "errors", "details", "detail", "stack", "meta", "cause", "sql", "query"];

const isDevelopment = (): boolean => (process.env.NODE_ENV ?? "development") === "development";

export const sanitizeErrorResponses: RequestHandler = (req, res, next) => {
  if (isDevelopment()) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);

  res.json = (body?: unknown) => {
    if (res.statusCode < 500 || !body || typeof body !== "object" || Array.isArray(body)) {
      return originalJson(body);
    }

    const record = body as Record<string, unknown>;
    const leaked = record.message ?? record.error ?? record.details;
    if (leaked && leaked !== GENERIC_MESSAGE) {
      // Logged server-side under the request id; the client sees only the generic message.
      logger.error("[5xx body scrubbed]", {
        status: res.statusCode,
        method: req.method,
        path: req.path,
        requestId: req.requestId,
        detail: leaked,
      });
    }

    const safe: Record<string, unknown> = { ...record };
    for (const key of UNSAFE_KEYS) delete safe[key];
    safe.success = false;
    safe.message = GENERIC_MESSAGE;
    if (req.requestId) safe.requestId = req.requestId;

    return originalJson(safe);
  };

  next();
};
