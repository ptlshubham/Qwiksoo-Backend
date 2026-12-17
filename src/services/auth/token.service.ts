import crypto from "crypto";
import jwt from "jsonwebtoken";
import type { Response } from "express";
import { env } from "../../config/env";

/**
 * Company-user tokens. Platform staff tokens live in services/platform-auth/ with their own
 * secret and audience - never mix the two (SECURITY_RULES.md §4).
 *
 * Access token: a short JWT carrying identity only - `sub` (user id) and `jti` (session id).
 * Nothing about permissions, role or company goes in it: authMiddleware reloads the user
 * from the database on every request, so a role change or deactivation applies at once.
 *
 * Refresh token: an opaque random string in an httpOnly cookie. Only its hash is stored.
 */

const ISSUER = "qwiksoo";
const AUDIENCE = "qwiksoo:app";

/** Current secret first, then the previous one while a rotation is in progress. */
const VERIFY_SECRETS = [env.JWT_SECRET, env.JWT_SECRET_PREVIOUS].filter((s): s is string => Boolean(s));

export interface AccessTokenClaims {
  sub: string;
  jti: string;
}

export function signAccessToken(userId: string, sessionJti: string): string {
  return jwt.sign({}, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: userId,
    jwtid: sessionJti,
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
}

/** Throws jwt.JsonWebTokenError (or a subclass) for any token that is not ours and current. */
export function verifyAccessToken(token: string): AccessTokenClaims {
  let lastError: unknown;
  for (const secret of VERIFY_SECRETS) {
    try {
      const decoded = jwt.verify(token, secret, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE });
      if (typeof decoded === "string" || !decoded.sub || !decoded.jti) {
        throw new jwt.JsonWebTokenError("token is missing sub or jti");
      }
      return { sub: decoded.sub, jti: decoded.jti };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export const newRefreshToken = (): string => crypto.randomBytes(48).toString("base64url");

export const hashToken = (token: string): string => crypto.createHash("sha256").update(token).digest("hex");

export const refreshTokenExpiry = (): Date => new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

export const REFRESH_COOKIE_NAME = "qw_refresh";

/** Sent only to /auth/*, never readable by page scripts. */
const REFRESH_COOKIE_PATH = "/auth";

export function setRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: env.NODE_ENV !== "development",
    sameSite: "lax",
    path: REFRESH_COOKIE_PATH,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, { path: REFRESH_COOKIE_PATH });
}
