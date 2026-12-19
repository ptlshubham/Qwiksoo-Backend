import type { Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../config/env";

/**
 * Platform-staff (Qwiksoo employee) access tokens, signed with PLATFORM_JWT_SECRET.
 * Refresh tokens are opaque, hashed in admin_refresh_token, and sent in their own cookie.
 */

const ISSUER = "qwiksoo";
const AUDIENCE = "qwiksoo:platform";

export interface PlatformTokenClaims {
  sub: string;
  jti: string;
  /** In seconds. */
  exp: number;
}

export function signPlatformAccessToken(platformUserId: string, sessionJti: string): string {
  return jwt.sign({}, env.PLATFORM_JWT_SECRET, {
    algorithm: "HS256",
    subject: platformUserId,
    jwtid: sessionJti,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: env.PLATFORM_ACCESS_TOKEN_TTL_SECONDS,
  });
}

/** Throws jwt.JsonWebTokenError (or a subclass) for any token that is not a current platform token. */
export function verifyPlatformAccessToken(token: string): PlatformTokenClaims {
  const decoded = jwt.verify(token, env.PLATFORM_JWT_SECRET, {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  if (typeof decoded === "string" || !decoded.sub || !decoded.jti || !decoded.exp) {
    throw new jwt.JsonWebTokenError("token is missing sub, jti or exp");
  }
  return { sub: decoded.sub, jti: decoded.jti, exp: decoded.exp };
}

export const ADMIN_REFRESH_COOKIE_NAME = "qw_admin_refresh";

// Sent only to /superAdmin/auth/*.
const ADMIN_REFRESH_COOKIE_PATH = "/superAdmin/auth";

export function setAdminRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie(ADMIN_REFRESH_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: env.NODE_ENV !== "development",
    sameSite: "lax",
    path: ADMIN_REFRESH_COOKIE_PATH,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  });
}

export function clearAdminRefreshCookie(res: Response): void {
  res.clearCookie(ADMIN_REFRESH_COOKIE_NAME, { path: ADMIN_REFRESH_COOKIE_PATH });
}
