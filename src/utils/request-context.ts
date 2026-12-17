import type { Request } from "express";
import type { AuthUser, PlatformUser } from "../types/auth.types";

/**
 * Accessors for what the auth middlewares put on the request.
 *
 * They throw a plain Error (answered as a 500 and logged) when the middleware did not run.
 * That is deliberate: a route that forgot its guard fails closed and loudly, instead of
 * running with `undefined` and quietly skipping a tenant filter.
 */

export function currentUser(req: Request): AuthUser {
  if (!req.user) throw new Error("currentUser(): route is not behind authMiddleware");
  return req.user;
}

export function currentSessionJti(req: Request): string {
  if (!req.sessionJti) throw new Error("currentSessionJti(): route is not behind authMiddleware");
  return req.sessionJti;
}

export function currentPlatformUser(req: Request): PlatformUser {
  if (!req.platformUser) throw new Error("currentPlatformUser(): route is not behind platformAuthMiddleware");
  return req.platformUser;
}

export function currentPlatformSessionJti(req: Request): string {
  if (!req.platformSessionJti) throw new Error("currentPlatformSessionJti(): route is not behind platformAuthMiddleware");
  return req.platformSessionJti;
}

/** Client details stored with a new session. Truncated to the column sizes. */
export function sessionMeta(req: Request): { ip?: string; userAgent?: string } {
  return { ip: req.ip?.slice(0, 45), userAgent: req.get("user-agent")?.slice(0, 500) };
}
