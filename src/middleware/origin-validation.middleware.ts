import type { RequestHandler } from "express";
import { logger } from "../utils/logger";

/**
 * CSRF defence: refuses a state-changing request whose browser Origin we do not serve.
 *
 * Most routes authenticate with an `Authorization: Bearer` header, which a cross-site form
 * cannot set. POST /superAdmin/auth/refresh-token authenticates on the httpOnly cookie alone, and
 * SameSite=Lax is its only other protection. CORS is not a CSRF control - it stops a
 * cross-origin script reading the response, not the request being made.
 *
 * Requests with neither Origin nor Referer pass: a browser always sends Origin on a
 * cross-site POST/PUT/PATCH/DELETE, so header-less callers are servers, mobile apps and
 * webhooks - which must verify a signature instead (SECURITY_RULES.md §1).
 */

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Prefixes exempt from the check: routes called from origins we cannot list (third-party
 * webhooks, customer websites) that authenticate by signature or API key, never by cookie.
 * Each entry needs a comment saying how it is authenticated instead.
 */
const EXEMPT_PREFIXES: string[] = [];

const LOCAL_DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;

export function isAllowedOrigin(origin: string, allowedOrigins: string[]): boolean {
  if (allowedOrigins.includes(origin)) return true;
  return (process.env.NODE_ENV ?? "development") === "development" && LOCAL_DEV_ORIGIN.test(origin);
}

const originOf = (value: string | undefined): string | null => {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

export const validateRequestOrigin =
  (allowedOrigins: string[]): RequestHandler =>
  (req, res, next) => {
    if (!STATE_CHANGING.has(req.method) || EXEMPT_PREFIXES.some((prefix) => req.path.startsWith(prefix))) {
      next();
      return;
    }

    // Origin is authoritative; Referer is a fallback for clients that strip Origin.
    const claimed = originOf(req.get("Origin")) ?? originOf(req.get("Referer"));
    if (!claimed || isAllowedOrigin(claimed, allowedOrigins)) {
      next();
      return;
    }

    logger.warn("[origin] blocked state-changing request", { method: req.method, path: req.path, origin: claimed });
    res.status(403).json({
      success: false,
      code: "ORIGIN_NOT_ALLOWED",
      message: "Request origin not allowed.",
      requestId: req.requestId,
    });
  };
