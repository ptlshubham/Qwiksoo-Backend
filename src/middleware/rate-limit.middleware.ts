import type { Request, RequestHandler, Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";

/**
 * Rate limiters. Any endpoint that is unauthenticated, checks a credential, sends an email or
 * SMS, or costs money takes one (SECURITY_RULES.md §6).
 *
 * Keys use req.ip, which is only the real client IP when TRUST_PROXY matches the number of
 * proxies in front of the app (config/env.ts).
 *
 * Counters live in process memory: per instance, and reset on restart. Before running more
 * than one instance, move them to a shared store (Redis) - see SECURITY_RULES.md §12.
 */

const MINUTE = 60 * 1000;

/** ipKeyGenerator groups IPv6 addresses by /56, so one host cannot rotate through its range. */
const byIp = (req: Request): string => ipKeyGenerator(req.ip ?? "");

/** The account being targeted (email in the body), else the IP. */
const byEmailOrIp = (req: Request): string => {
  const email: unknown = req.body?.email;
  return typeof email === "string" && email.trim() ? `email:${email.trim().toLowerCase()}` : byIp(req);
};

const limiter = (options: {
  windowMs: number;
  limit: number;
  key: (req: Request) => string;
  message: string;
  code?: string;
  countOnly401?: boolean;
}): RequestHandler =>
  rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    keyGenerator: options.key,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    ...(options.countOnly401
      ? { skipSuccessfulRequests: true, requestWasSuccessful: (_req: Request, res: Response) => res.statusCode !== 401 }
      : {}),
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        code: options.code ?? "RATE_LIMITED",
        message: options.message,
        requestId: req.requestId,
      });
    },
  });

/** File uploads by a signed-in person (storage costs money). Goes after the auth guard. */
export const uploadLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 20,
  key: (req) => (req.platformUser ? `admin:${req.platformUser.id}` : byIp(req)),
  message: "Too many uploads. Please try again in a few minutes.",
});

/** Credential endpoints (login, password reset, 2FA): one network's total budget. */
export const authLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 100,
  key: byIp,
  message: "Too many attempts. Please try again in 15 minutes.",
});

/**
 * 10 failed sign-ins for one email lock that email for 15 minutes. Only 401 answers count, so
 * a correct password never adds to it. Trade-off: anyone can lock a known email for 15
 * minutes - accepted, because the alternative is unlimited password guessing.
 */
export const loginLockoutLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  key: byEmailOrIp,
  countOnly401: true,
  code: "LOGIN_LOCKED",
  message: "Too many failed sign-in attempts. Please try again in 15 minutes.",
});

/** POST /superAdmin/auth/refresh-token. Generous: every open tab refreshes. */
export const refreshLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 300,
  key: byIp,
  message: "Too many requests. Please try again shortly.",
});

/** Sign-up. */
export const registrationLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 10,
  key: byIp,
  message: "Too many sign-up attempts. Please try again later.",
});

/** One-time-code verification: per account, so a 6-digit code cannot be brute-forced. */
export const otpVerifyLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  key: byEmailOrIp,
  message: "Too many attempts. Please request a new code.",
});

/** Unauthenticated public forms (contact, demo request, newsletter). */
export const publicFormLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many submissions. Please try again later.",
});

/** Public file links (/files/<key>). Loose: a page can show many images, and browsers cache the redirect. */
export const fileLimiter = limiter({
  windowMs: MINUTE,
  limit: 600,
  key: byIp,
  message: "Too many file requests. Please try again in a minute.",
});

/** Test emails from the admin portal: each one reaches a real inbox. */
export const testEmailLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many test emails. Please try again in 15 minutes.",
});

/** Platform staff sign-in. Staff are few; this is tight on purpose. */
export const platformAuthLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many attempts. Please try again in 15 minutes.",
});
