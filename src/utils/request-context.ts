import type { Request } from "express";

// Request types live here too: PlatformUser, SessionMeta and the Express Request fields.

/** A signed-in Qwiksoo staff member (admin_user), as platformAuthMiddleware loads it. */
export interface PlatformUser {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  /** Holds the locked "Super admin" role. */
  isSuperAdmin: boolean;
}

/** Client details stored with a session or audit row. */
export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

declare global {
  namespace Express {
    interface Request {
      /** Correlation id, set by requestId middleware on every request. */
      requestId?: string;
      /** Set only by platformAuthMiddleware. Read it through currentPlatformUser(req). */
      platformUser?: PlatformUser;
      /** Session id (`jti`) of the platform access token. */
      platformSessionJti?: string;
    }
  }
}

/**
 * Accessors for what platformAuthMiddleware puts on the request.
 *
 * They throw a plain Error (answered as a 500 and logged) when the middleware did not run, so
 * a route that forgot its guard fails closed and loudly instead of running with `undefined`.
 */

export function currentPlatformUser(req: Request): PlatformUser {
  if (!req.platformUser) throw new Error("currentPlatformUser(): route is not behind platformAuthMiddleware");
  return req.platformUser;
}

export function currentPlatformSessionJti(req: Request): string {
  if (!req.platformSessionJti) throw new Error("currentPlatformSessionJti(): route is not behind platformAuthMiddleware");
  return req.platformSessionJti;
}

/** Client details stored with a new session. Truncated to the column sizes. */
export function sessionMeta(req: Request): SessionMeta {
  return { ip: req.ip?.slice(0, 45), userAgent: req.get("user-agent")?.slice(0, 500) };
}
