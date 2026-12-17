import jwt from "jsonwebtoken";
import { env } from "../../config/env";

/**
 * Platform-staff (Qwiksoo employee) tokens. Separate secret AND separate audience from company
 * tokens, so a company token can never pass platformAuthMiddleware and the reverse
 * (SECURITY_RULES.md §4). config/env.ts refuses to boot if the two secrets are equal.
 *
 * No refresh token: platform sessions are short and staff sign in again.
 */

const ISSUER = "qwiksoo";
const AUDIENCE = "qwiksoo:platform";

export interface PlatformTokenClaims {
  sub: string;
  jti: string;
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
  if (typeof decoded === "string" || !decoded.sub || !decoded.jti) {
    throw new jwt.JsonWebTokenError("token is missing sub or jti");
  }
  return { sub: decoded.sub, jti: decoded.jti };
}
