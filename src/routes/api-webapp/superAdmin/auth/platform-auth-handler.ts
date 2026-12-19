import crypto from "crypto";
import type { Prisma, admin_attempt_type, admin_block_reason, admin_block_subject } from "@prisma/client";
import { z } from "zod";
import prisma from "../../../../config/dbPrisma";
import { env } from "../../../../config/env";
import type { SessionMeta } from "../../../../utils/request-context";
import { hashToken, newRefreshToken, refreshTokenExpiry } from "../../../../services/auth/token.service";
import { decryptSecret } from "../../../../services/auth/two-factor.service";
import { queueTemplateEmail } from "../../../../services/mail/email-queue.service";
import {
  describeUserAgent,
  endAdminSessions,
  inviteKey,
  newUserToken,
  writeAuditLog,
  type AuditActor,
} from "../../../../services/platform-auth/admin-auth.service";
import { recheckStaffSockets } from "../../../../services/socket/socket.service";
import { signPlatformAccessToken } from "../../../../services/platform-auth/platform-token.service";
import * as redisService from "../../../../services/redis/redis.service";
import { fileUrl } from "../../../../services/storage/storage.service";
import { ApiError, NotFoundError } from "../../../../utils/api-errors";
import { logger } from "../../../../utils/logger";

// Sign-in limits. Fixed until an editable security policy table exists (docs/db/README.md).
export const MAX_FAILED_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_SECONDS = 30 * 60;
export const BLOCK_MINUTES = 30;
export const OTP_EXPIRY_SECONDS = 10 * 60;
export const RESET_TOKEN_SECONDS = 10 * 60;
// Matches the portal's resend countdown.
export const RESEND_COOLDOWN_SECONDS = 30;
const MAX_RESET_CODES_PER_HOUR = 5;
/** Two tabs refreshing at once both present the same token; the loser gets 409 and retries. */
export const REFRESH_GRACE_MS = 15_000;

// Same message and bcrypt cost for "no such email" and "wrong password".
export const INVALID_CREDENTIALS = "Invalid email or password";
export const WRONG_CODE = "That code is wrong or has expired.";
export const BAD_INVITE =
  "This invite link has expired or was already used. Ask the admin who invited you to resend your invite. Already set your password? Log in instead.";
export const INVITE_PENDING =
  "You haven't set your password yet. Open the invite link from your email. Lost it or it expired? Ask an admin to resend your invite.";
export const RESET_EXPIRED = "This reset has expired. Request a new code.";
export const TWO_FACTOR_CHALLENGE_SECONDS = 5 * 60;
export const CHALLENGE_EXPIRED = "Your sign-in timed out. Enter your password again.";

const BLOCK_REASON: Record<admin_attempt_type, admin_block_reason> = {
  PASSWORD: "PASSWORD_ATTEMPTS",
  OTP_PASSWORD_RESET: "OTP_ATTEMPTS",
  TWO_FACTOR: "TWO_FACTOR_ATTEMPTS",
  INVITE_ACCEPT: "OTP_ATTEMPTS",
};

const resetCodeKey = (adminUserId: string) => `admin-otp:reset:${adminUserId}`;
const resetTokenKey = (adminUserId: string) => `admin-otp:reset-token:${adminUserId}`;
const challengeKey = (adminUserId: string) => `admin-2fa:challenge:${adminUserId}`;
const resetCooldownKey = (email: string) => `admin-otp:reset-cooldown:${email}`;
const resetSentKey = (email: string) => `admin-otp:reset-sent:${email}`;

export interface BlockSubject {
  type: admin_block_subject;
  value: string;
}

const ACTOR_FIELDS = { id: true, name: true, role: { select: { name: true } } } satisfies Prisma.admin_userSelect;

const toActor = (user: { id: string; name: string; role: { name: string } }): AuditActor => ({
  id: user.id,
  name: user.name,
  roleName: user.role.name,
});

const PROFILE_FIELDS = {
  id: true,
  name: true,
  email: true,
  phone: true,
  avatarKey: true,
  jobTitle: true,
  department: true,
  status: true,
  twoFactorEnabled: true,
  notifyAssigned: true,
  notifyDigest: true,
  notifyUrgent: true,
  lastActiveAt: true,
  createdAt: true,
} satisfies Prisma.admin_userSelect;

// ---------------------------------------------------------------- tokens and codes

const sameHash = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function userIdFromToken(token: string): string | null {
  const id = token.split(".")[0];
  return z.uuid().safeParse(id).success ? id : null;
}

async function tokenMatches(key: string, token: string): Promise<boolean> {
  const stored = await redisService.get<{ tokenHash: string }>(key);
  return Boolean(stored && sameHash(stored.tokenHash, hashToken(token)));
}

/** The invited person's id, or null when the token is not a live invite. */
export async function inviteTokenUser(token: string): Promise<string | null> {
  const adminUserId = userIdFromToken(token);
  return adminUserId && (await tokenMatches(inviteKey(adminUserId), token)) ? adminUserId : null;
}

// ---------------------------------------------------------------- two-step sign-in

/** After a correct password: a short-lived token that lets the person finish with their code. */
export async function issueTwoFactorChallenge(adminUserId: string): Promise<string> {
  const token = newUserToken(adminUserId);
  if (!(await redisService.set(challengeKey(adminUserId), { tokenHash: hashToken(token) }, TWO_FACTOR_CHALLENGE_SECONDS))) {
    throw new ApiError(503, "Sign-in is unavailable right now. Please try again shortly.", "TWO_FACTOR_UNAVAILABLE");
  }
  return token;
}

/** The person behind a live challenge. Not used up here: a wrong code may be retried until the block. */
export async function challengeUser(token: string) {
  const adminUserId = userIdFromToken(token);
  if (!adminUserId || !(await tokenMatches(challengeKey(adminUserId), token))) return null;
  const user = await prisma.admin_user.findFirst({
    where: { id: adminUserId, isDeleted: false },
    select: { id: true, email: true, status: true, twoFactorEnabled: true, twoFactorSecret: true },
  });
  if (!user) return null;
  const { twoFactorSecret, ...rest } = user;
  return { ...rest, secret: decryptSecret(twoFactorSecret) };
}

export async function endTwoFactorChallenge(adminUserId: string): Promise<void> {
  await redisService.del(challengeKey(adminUserId));
}

/** One use: the reset token is deleted once read. */
export async function consumeResetToken(token: string): Promise<string | null> {
  const adminUserId = userIdFromToken(token);
  if (!adminUserId || !(await tokenMatches(resetTokenKey(adminUserId), token))) return null;
  await redisService.del(resetTokenKey(adminUserId));
  return adminUserId;
}

/**
 * POST /forgot-password and its resend. An unknown or inactive email is a 404, by decision
 * (SECURITY_RULES.md §9); the IP limiter on the route slows anyone probing emails.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await findAdminForLogin(email);
  if (user?.status !== "ACTIVE") throw new NotFoundError("No active account uses that email.", "ACCOUNT_NOT_FOUND");

  if (!(await redisService.setIfNotExists(resetCooldownKey(email), 1, RESEND_COOLDOWN_SECONDS))) {
    const wait = await redisService.ttl(resetCooldownKey(email));
    if (wait > 0) throw new ApiError(429, `Wait ${wait} second${wait === 1 ? "" : "s"} before asking for another code.`, "RESEND_TOO_SOON");
  }
  const sent = await redisService.increment(resetSentKey(email), 60 * 60);
  if (sent !== null && sent > MAX_RESET_CODES_PER_HOUR) {
    throw new ApiError(429, "Too many codes were asked for this email. Try again in an hour.", "RESET_CODE_LIMIT");
  }

  await sendPasswordResetCode(user).catch(async (error: unknown) => {
    // Nothing reached the person, so let them try again at once.
    await redisService.del(resetCooldownKey(email));
    throw error;
  });
}

async function sendPasswordResetCode(user: { id: string; name: string; email: string }): Promise<void> {
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  const saved = await redisService.set(resetCodeKey(user.id), { codeHash: hashToken(`${user.id}:${code}`) }, OTP_EXPIRY_SECONDS);
  if (!saved) {
    logger.error("[admin-auth] reset code not stored - Redis unavailable", { adminUserId: user.id });
    throw new ApiError(503, "Password reset is unavailable right now. Please try again shortly.", "RESET_UNAVAILABLE");
  }

  const isDev = env.NODE_ENV === "development";
  if (isDev) logger.info(`[admin-auth] password reset code ${code} (development only)`, { adminUserId: user.id });
  const vars = { name: user.name, code, minutes: String(Math.round(OTP_EXPIRY_SECONDS / 60)) };
  const sent = await queueTemplateEmail("admin-reset-code", user.email, vars, { validForSeconds: OTP_EXPIRY_SECONDS, urgent: true }).then(
    () => true,
    (error: unknown) => {
      logger.error("[admin-auth] password reset email not sent", { adminUserId: user.id, error });
      return false;
    }
  );
  // In development the code is in the log above, so the flow can go on without the email.
  if (sent || isDev) return;
  await redisService.del(resetCodeKey(user.id));
  throw new ApiError(503, "We couldn't send the email. Please try again shortly.", "RESET_EMAIL_FAILED");
}

export async function resetCodeMatches(adminUserId: string, code: string): Promise<boolean> {
  const stored = await redisService.get<{ codeHash: string }>(resetCodeKey(adminUserId));
  return Boolean(stored && sameHash(stored.codeHash, hashToken(`${adminUserId}:${code}`)));
}

/** Swaps a verified code for a short-lived token that authorises setting the new password. */
export async function issueResetToken(adminUserId: string): Promise<string> {
  await redisService.del(resetCodeKey(adminUserId));
  const resetToken = newUserToken(adminUserId);
  if (!(await redisService.set(resetTokenKey(adminUserId), { tokenHash: hashToken(resetToken) }, RESET_TOKEN_SECONDS))) {
    throw new ApiError(503, "Password reset is unavailable right now. Please try again shortly.", "RESET_UNAVAILABLE");
  }
  return resetToken;
}

// ---------------------------------------------------------------- attempts and blocks

export const emailSubject = (email: string): BlockSubject => ({ type: "EMAIL", value: email });

export function blockSubjects(email: string | null, ip: string | undefined, adminUserId: string | undefined): BlockSubject[] {
  const subjects: BlockSubject[] = [];
  if (email) subjects.push(emailSubject(email));
  if (ip) subjects.push({ type: "IP", value: ip });
  if (adminUserId) subjects.push({ type: "USER", value: adminUserId });
  return subjects;
}

export async function assertNotBlocked(subjects: BlockSubject[]): Promise<void> {
  if (subjects.length === 0) return;
  const block = await prisma.admin_block_list.findFirst({
    where: {
      unblockedAt: null,
      OR: subjects.map((s) => ({ subjectType: s.type, subjectValue: s.value })),
      AND: [{ OR: [{ blockedUntil: null }, { blockedUntil: { gt: new Date() } }] }],
    },
    select: { blockedUntil: true },
    orderBy: { blockedUntil: { sort: "desc", nulls: "first" } },
  });
  if (!block) return;
  if (!block.blockedUntil) throw new ApiError(429, "Sign-in is blocked. Contact a super admin.", "TEMPORARILY_BLOCKED");

  const minutes = Math.max(1, Math.ceil((block.blockedUntil.getTime() - Date.now()) / 60_000));
  throw new ApiError(429, `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, "TEMPORARILY_BLOCKED");
}

export interface AttemptInput {
  type: admin_attempt_type;
  subject: BlockSubject;
  success: boolean;
  adminUserId: string | null;
  email: string | null;
  failureReason?: string;
  meta: SessionMeta;
}

// Redis keeps the live counter; every try is saved with the counter value it reached.
export async function recordAttempt(input: AttemptInput): Promise<void> {
  const counterKey = `admin-attempts:${input.type}:${input.subject.type}:${input.subject.value}`;

  let attemptNo: number;
  let block: { reason: admin_block_reason; failedCount: number; blockedUntil: Date } | null = null;
  if (input.success) {
    attemptNo = ((await redisService.get<number>(counterKey)) ?? 0) + 1;
    await redisService.del(counterKey);
  } else {
    const count = await redisService.increment(counterKey, ATTEMPT_WINDOW_SECONDS);
    attemptNo = count ?? 0;
    if (count !== null && count >= MAX_FAILED_ATTEMPTS) {
      block = { reason: BLOCK_REASON[input.type], failedCount: count, blockedUntil: new Date(Date.now() + BLOCK_MINUTES * 60_000) };
      await redisService.del(counterKey);
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.admin_login_attempt.create({
      data: {
        adminUserId: input.adminUserId,
        email: input.email,
        attemptType: input.type,
        success: input.success,
        failureReason: input.failureReason ?? null,
        attemptNo,
        causedBlock: block !== null,
        ipAddress: input.meta.ip,
        userAgent: input.meta.userAgent,
      },
      select: { id: true },
    });
    if (!block) return;

    await tx.admin_block_list.create({
      data: { subjectType: input.subject.type, subjectValue: input.subject.value, adminUserId: input.adminUserId, ...block },
      select: { id: true },
    });
    await writeAuditLog(
      {
        actor: null,
        category: "SIGN_IN",
        action: `Blocked after ${block.failedCount} failed attempts`,
        targetType: input.subject.type,
        targetLabel: input.subject.value,
        failed: true,
        meta: input.meta,
      },
      tx
    );
  });
}

// ---------------------------------------------------------------- sessions

/** Creates the session row and its first refresh token. The route sets the cookie. */
export async function startAdminSession(adminUserId: string, meta: SessionMeta, auditAction: string) {
  const sessionJti = crypto.randomUUID();
  const refreshToken = newRefreshToken();
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.admin_login_history.create({
      data: {
        adminUserId,
        tokenId: sessionJti,
        loginTime: now,
        lastActiveAt: now,
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
        ...describeUserAgent(meta.userAgent),
      },
      select: { id: true },
    });
    await tx.admin_refresh_token.create({
      data: { adminUserId, sessionJti, tokenHash: hashToken(refreshToken), expiresAt: refreshTokenExpiry() },
      select: { id: true },
    });
    const user = await tx.admin_user.update({ where: { id: adminUserId }, data: { lastActiveAt: now }, select: ACTOR_FIELDS });
    await writeAuditLog({ actor: toActor(user), category: "SIGN_IN", action: auditAction, meta }, tx);
  });

  return {
    accessToken: signPlatformAccessToken(adminUserId, sessionJti),
    expiresIn: env.PLATFORM_ACCESS_TOKEN_TTL_SECONDS,
    refreshToken,
  };
}

export function findAdminRefreshToken(tokenHash: string) {
  return prisma.admin_refresh_token.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      adminUserId: true,
      sessionJti: true,
      expiresAt: true,
      rotatedAt: true,
      revokedAt: true,
      session: { select: { logoutTime: true } },
      adminUser: { select: { status: true, isDeleted: true } },
    },
  });
}

/** Null when another request rotated it first. Conditional on rotatedAt still being null. */
export async function rotateAdminRefreshToken(current: { id: string; adminUserId: string; sessionJti: string }) {
  const refreshToken = newRefreshToken();
  const rotated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.admin_refresh_token.updateMany({
      where: { id: current.id, rotatedAt: null, revokedAt: null },
      data: { rotatedAt: new Date() },
    });
    if (claimed.count === 0) return false;
    await tx.admin_refresh_token.create({
      data: {
        adminUserId: current.adminUserId,
        sessionJti: current.sessionJti,
        tokenHash: hashToken(refreshToken),
        expiresAt: refreshTokenExpiry(),
      },
      select: { id: true },
    });
    return true;
  });
  if (!rotated) return null;

  return {
    accessToken: signPlatformAccessToken(current.adminUserId, current.sessionJti),
    expiresIn: env.PLATFORM_ACCESS_TOKEN_TTL_SECONDS,
    refreshToken,
  };
}

// ---------------------------------------------------------------- accounts

export function findAdminForLogin(email: string) {
  return prisma.admin_user.findFirst({
    where: { email, isDeleted: false },
    select: { id: true, name: true, email: true, passwordHash: true, status: true, twoFactorEnabled: true },
  });
}

export async function getAdminProfile(id: string) {
  const { avatarKey, ...profile } = await prisma.admin_user.findFirstOrThrow({ where: { id, isDeleted: false }, select: PROFILE_FIELDS });
  return { ...profile, avatarUrl: fileUrl(avatarKey) };
}

export async function getAdminPasswordHash(id: string): Promise<string | null> {
  const user = await prisma.admin_user.findFirst({ where: { id, isDeleted: false }, select: { passwordHash: true } });
  return user?.passwordHash ?? null;
}

/** False when the person is not an active account. Ends their other sessions. */
export async function setAdminPassword(
  adminUserId: string,
  passwordHash: string,
  options: { keepSessionJti?: string; action: string; meta: SessionMeta }
): Promise<boolean> {
  const changed = await prisma.$transaction(async (tx) => {
    const updated = await tx.admin_user.updateMany({
      where: { id: adminUserId, isDeleted: false, status: "ACTIVE" },
      data: { passwordHash, passwordChangedAt: new Date() },
    });
    if (updated.count === 0) return false;

    await endAdminSessions({ adminUserId, exceptSessionJti: options.keepSessionJti }, "PASSWORD_CHANGED", tx);
    const user = await tx.admin_user.findUniqueOrThrow({ where: { id: adminUserId }, select: ACTOR_FIELDS });
    await writeAuditLog(
      { actor: toActor(user), category: "SETTINGS", action: options.action, targetType: "admin_user", targetId: adminUserId, meta: options.meta },
      tx
    );
    return true;
  });
  if (changed) recheckStaffSockets(adminUserId);
  return changed;
}

/** Null when there is no pending invite for this person. Clears the invite on success. */
export async function activateInvitedAdmin(
  adminUserId: string,
  input: { passwordHash: string; name?: string; meta: SessionMeta }
): Promise<{ id: string } | null> {
  const user = await prisma.$transaction(async (tx) => {
    const updated = await tx.admin_user.updateMany({
      where: { id: adminUserId, isDeleted: false, status: "INVITED" },
      data: {
        passwordHash: input.passwordHash,
        passwordChangedAt: new Date(),
        status: "ACTIVE",
        ...(input.name ? { name: input.name } : {}),
      },
    });
    if (updated.count === 0) return null;

    const row = await tx.admin_user.findUniqueOrThrow({ where: { id: adminUserId }, select: ACTOR_FIELDS });
    await writeAuditLog(
      { actor: toActor(row), category: "USERS", action: "Accepted their invite", targetType: "admin_user", targetId: row.id, meta: input.meta },
      tx
    );
    return { id: row.id };
  });
  if (user) await redisService.del(inviteKey(adminUserId));
  return user;
}
