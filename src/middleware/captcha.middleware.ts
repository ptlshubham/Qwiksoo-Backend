import type { RequestHandler } from "express";
import { env } from "../config/env";
import { logger } from "../utils/logger";

/**
 * Requires a valid Cloudflare Turnstile token (`captchaToken` in the body) on public forms and
 * sign-in. Put it after the rate limiters and before validate().
 *
 * Development (NODE_ENV=development): off, no check and no warning.
 *
 * Not configured (no TURNSTILE_SECRET_KEY):
 *   - CAPTCHA_ENFORCE=false (default): the request passes and a warning is logged, at most
 *     once a minute per route. This is a FAIL-OPEN gap - the rate limiter is then the only
 *     protection. It is the default so local development works without keys.
 *   - CAPTCHA_ENFORCE=true: the request is refused with 503. Set this in every deployed
 *     environment once the key is in, so a lost key fails closed instead of silently.
 *
 * Configured: a missing or invalid token is a 403.
 */

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const WARN_INTERVAL_MS = 60_000;
const lastWarnedAt = new Map<string, number>();

function warnUnconfigured(route: string): void {
  const now = Date.now();
  if (now - (lastWarnedAt.get(route) ?? 0) < WARN_INTERVAL_MS) return;
  lastWarnedAt.set(route, now);
  logger.warn(`[captcha] TURNSTILE_SECRET_KEY is not set - ${route} is accepting requests unchallenged`);
}

export const requireCaptcha: RequestHandler = async (req, res, next) => {
  const route = `${req.method} ${req.baseUrl}${req.path}`;
  const refuse = (status: number, code: string, message: string) => {
    res.status(status).json({ success: false, code, message, requestId: req.requestId });
  };

  if (env.NODE_ENV === "development") {
    next();
    return;
  }

  if (!env.TURNSTILE_SECRET_KEY) {
    if (env.CAPTCHA_ENFORCE) {
      logger.error(`[captcha] CAPTCHA_ENFORCE is on but TURNSTILE_SECRET_KEY is not set - refusing ${route}`);
      refuse(503, "CAPTCHA_UNAVAILABLE", "Verification is temporarily unavailable. Please try again shortly.");
      return;
    }
    warnUnconfigured(route);
    next();
    return;
  }

  const token: unknown = req.body?.captchaToken;
  if (typeof token !== "string" || !token) {
    refuse(403, "CAPTCHA_FAILED", "Captcha verification failed. Please refresh the page and try again.");
    return;
  }

  try {
    const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
    if (req.ip) form.set("remoteip", req.ip);
    const response = await fetch(VERIFY_URL, { method: "POST", body: form, signal: AbortSignal.timeout(5000) });
    const result = (await response.json()) as { success?: boolean; "error-codes"?: string[] };

    if (result.success === true) {
      next();
      return;
    }
    // The error codes are what distinguish a bot from a site-key / secret mismatch during setup.
    logger.warn("[captcha] rejected", { route, codes: result["error-codes"] });
  } catch (error) {
    logger.error("[captcha] verification request failed", { route, error });
    refuse(503, "CAPTCHA_UNAVAILABLE", "Verification is temporarily unavailable. Please try again shortly.");
    return;
  }

  refuse(403, "CAPTCHA_FAILED", "Captcha verification failed. Please refresh the page and try again.");
};
