import { createHash } from "crypto";
import type { Request, RequestHandler, Response } from "express";
import { ipKeyGenerator, MemoryStore, rateLimit, type IncrementResponse, type Options, type Store } from "express-rate-limit";
import * as redisService from "../services/redis/redis.service";

/**
 * Rate limiters. Any endpoint that is unauthenticated, checks a credential, sends an email or
 * SMS, or costs money takes one (SECURITY_RULES.md §6).
 *
 * Keys use req.ip, which is only the real client IP when TRUST_PROXY matches the number of
 * proxies in front of the app (config/env.ts).
 *
 * Counters are in Redis, so every API process shares them and a restart keeps them.
 */

const MINUTE = 60 * 1000;

/** ipKeyGenerator groups IPv6 addresses by /56, so one host cannot rotate through its range. */
const byIp = (req: Request): string => ipKeyGenerator(req.ip ?? "");

/** The account being targeted (email in the body), else the IP. */
const byEmailOrIp = (req: Request): string => {
  const email: unknown = req.body?.email;
  return typeof email === "string" && email.trim() ? `email:${email.trim().toLowerCase()}` : byIp(req);
};

/** While Redis is down each process counts in its own memory: a looser limit, never none. */
class RedisStore implements Store {
  readonly prefix: string;
  private ttlSeconds = 0;
  private readonly memory = new MemoryStore();

  constructor(name: string) {
    this.prefix = `rate-limit:${name}:`;
  }

  init(options: Options): void {
    this.ttlSeconds = Math.ceil(options.windowMs / 1000);
    this.memory.init(options);
  }

  /** Hashed: it can be an email or an IP, and as long as the sender likes. */
  private keyOf(key: string): string {
    return this.prefix + createHash("sha256").update(key).digest("hex").slice(0, 32);
  }

  async increment(key: string): Promise<IncrementResponse> {
    const hit = await redisService.incrementWindow(this.keyOf(key), this.ttlSeconds);
    return hit ? { totalHits: hit.count, resetTime: new Date(Date.now() + hit.msLeft) } : this.memory.increment(key);
  }

  async decrement(key: string): Promise<void> {
    if (!(await redisService.decrement(this.keyOf(key)))) await this.memory.decrement(key);
  }

  async resetKey(key: string): Promise<void> {
    await redisService.del(this.keyOf(key));
    await this.memory.resetKey(key);
  }
}

const limiter = (options: {
  /** Part of the Redis key, so no two limiters may share one. */
  name: string;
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
    store: new RedisStore(options.name),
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
  name: "upload",
  windowMs: 15 * MINUTE,
  limit: 20,
  key: (req) => (req.platformUser ? `admin:${req.platformUser.id}` : byIp(req)),
  message: "Too many uploads. Please try again in a few minutes.",
});

/** Credential endpoints (login, password reset, 2FA): one network's total budget. */
export const authLimiter = limiter({
  name: "auth",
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
  name: "login-lockout",
  windowMs: 15 * MINUTE,
  limit: 10,
  key: byEmailOrIp,
  countOnly401: true,
  code: "LOGIN_LOCKED",
  message: "Too many failed sign-in attempts. Please try again in 15 minutes.",
});

/** POST /superAdmin/auth/refresh-token. Generous: every open tab refreshes. */
export const refreshLimiter = limiter({
  name: "refresh",
  windowMs: 15 * MINUTE,
  limit: 300,
  key: byIp,
  message: "Too many requests. Please try again shortly.",
});

/** Sign-up. */
export const registrationLimiter = limiter({
  name: "registration",
  windowMs: 60 * MINUTE,
  limit: 10,
  key: byIp,
  message: "Too many sign-up attempts. Please try again later.",
});

/** One-time-code verification: per account, so a 6-digit code cannot be brute-forced. */
export const otpVerifyLimiter = limiter({
  name: "otp-verify",
  windowMs: 15 * MINUTE,
  limit: 10,
  key: byEmailOrIp,
  message: "Too many attempts. Please request a new code.",
});

/** Unauthenticated public forms (contact, demo request, newsletter). */
export const publicFormLimiter = limiter({
  name: "public-form",
  windowMs: 60 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many submissions. Please try again later.",
});

/** Public file links (/files/<key>). Loose: a page can show many images, and browsers cache the redirect. */
export const fileLimiter = limiter({
  name: "file",
  windowMs: MINUTE,
  limit: 600,
  key: byIp,
  message: "Too many file requests. Please try again in a minute.",
});

/** The apps' launch check. Loose: a mobile network can put many phones behind one address. */
export const versionCheckLimiter = limiter({
  name: "version-check",
  windowMs: MINUTE,
  limit: 300,
  key: byIp,
  message: "Too many requests. Please try again in a minute.",
});

/** Test emails from the admin portal: each one reaches a real inbox. */
export const testEmailLimiter = limiter({
  name: "test-email",
  windowMs: 15 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many test emails. Please try again in 15 minutes.",
});

/** "Run checks now" on API health: each run calls the outside providers. */
export const healthCheckLimiter = limiter({
  name: "health-check",
  windowMs: 15 * MINUTE,
  limit: 10,
  key: byIp,
  message: "Too many checks. Please try again in 15 minutes; they also run by themselves.",
});

/** Platform staff sign-in. Staff are few; this is tight on purpose. */
export const platformAuthLimiter = limiter({
  name: "platform-auth",
  windowMs: 15 * MINUTE,
  limit: 20,
  key: byIp,
  message: "Too many attempts. Please try again in 15 minutes.",
});
