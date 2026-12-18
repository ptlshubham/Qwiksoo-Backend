import crypto from "crypto";
import { env } from "../../config/env";

// Opaque refresh tokens and one-use links (invites, resets). Only the hash is stored.
// Access tokens are in services/platform-auth/platform-token.service.ts.

export const newRefreshToken = (): string => crypto.randomBytes(48).toString("base64url");

export const hashToken = (token: string): string => crypto.createHash("sha256").update(token).digest("hex");

export const refreshTokenExpiry = (): Date => new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
