import crypto from "crypto";
import QRCode from "qrcode";
import speakeasy from "speakeasy";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";

// TOTP two-step for admin staff. Secrets are encrypted at rest (AES-256-GCM), a code may be one
// 30-second step early or late, and each code is accepted once.

const ISSUER = "Qwiksoo Admin";
const STEP_SECONDS = 30;
// Steps accepted either side of now. A dev laptop clock often drifts, so development allows ±3 minutes.
const WINDOW = env.NODE_ENV === "development" ? 6 : 1;
// env.ts requires TWO_FACTOR_KEY outside development.
const KEY = crypto.createHash("sha256").update(env.TWO_FACTOR_KEY ?? `dev-two-factor:${env.PLATFORM_JWT_SECRET}`).digest();

export interface NewTotpSecret {
  /** Base32, as authenticator apps take it. */
  secret: string;
  otpauthUrl: string;
  qrCode: string;
}

export async function newTotpSecret(email: string): Promise<NewTotpSecret> {
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const otpauthUrl = speakeasy.otpauthURL({ secret, encoding: "base32", label: `${ISSUER}:${email}`, issuer: ISSUER, period: STEP_SECONDS });
  return { secret, otpauthUrl, qrCode: await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 240 }) };
}

export function encryptSecret(secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

/** Null when the value was not encrypted with this key (e.g. TWO_FACTOR_KEY changed). */
export function decryptSecret(stored: string | null): string | null {
  const [version, iv, tag, data] = stored?.split(".") ?? [];
  if (version !== "v1" || !iv || !tag || !data) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    logger.error("[two-factor] a stored secret could not be decrypted - was TWO_FACTOR_KEY changed?");
    return null;
  }
}

/**
 * True for a current code that has not been used yet. The used step is kept in Redis, so a code
 * seen over someone's shoulder can't be replayed; with Redis down every code is refused.
 */
export async function checkTotp(adminUserId: string, secret: string | null, code: string): Promise<boolean> {
  if (!secret || !/^\d{6}$/.test(code)) return false;
  const match = speakeasy.totp.verifyDelta({ secret, encoding: "base32", token: code, window: WINDOW, step: STEP_SECONDS });
  if (!match) return false;
  const step = Math.floor(Date.now() / 1000 / STEP_SECONDS) + match.delta;
  return redisService.setIfNotExists(`admin-2fa:used:${adminUserId}:${step}`, 1, STEP_SECONDS * (2 * WINDOW + 2));
}
