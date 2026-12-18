import type { Prisma } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { verifyPassword } from "../../../../services/auth/password.service";
import { checkTotp, decryptSecret, encryptSecret, newTotpSecret } from "../../../../services/auth/two-factor.service";
import { describeUserAgent, writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import * as redisService from "../../../../services/redis/redis.service";
import { removeAvatar, setAvatar } from "../../../../services/storage/avatar.service";
import { fileUrl } from "../../../../services/storage/storage.service";
import { ApiError, ConflictError, ValidationError } from "../../../../utils/api-errors";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";

// The signed-in person's own account: profile, photo, notifications, two-step and their history.

const SETUP_SECONDS = 10 * 60;
const WRONG_CODE = "That code is wrong or has expired.";
const setupKey = (adminUserId: string) => `admin-2fa:setup:${adminUserId}`;

const ACCOUNT_FIELDS = {
  id: true,
  name: true,
  email: true,
  phone: true,
  jobTitle: true,
  department: true,
  avatarKey: true,
  twoFactorEnabled: true,
  passwordChangedAt: true,
  notifyAssigned: true,
  notifyDigest: true,
  notifyUrgent: true,
} satisfies Prisma.admin_userSelect;

type AccountRow = Prisma.admin_userGetPayload<{ select: typeof ACCOUNT_FIELDS }>;

const toNotifications = (row: Pick<AccountRow, "notifyAssigned" | "notifyDigest" | "notifyUrgent">) => ({
  assigned: row.notifyAssigned,
  digest: row.notifyDigest,
  urgent: row.notifyUrgent,
});

const toAccount = ({ avatarKey, notifyAssigned, notifyDigest, notifyUrgent, ...row }: AccountRow) => ({
  ...row,
  avatarUrl: fileUrl(avatarKey),
  notifications: toNotifications({ notifyAssigned, notifyDigest, notifyUrgent }),
});

// ---------------------------------------------------------------- profile

export interface ProfileInput {
  name: string;
  phone: string | null;
  jobTitle: string | null;
}

export interface NotificationsInput {
  assigned?: boolean;
  digest?: boolean;
  urgent?: boolean;
}

export async function getAccount(adminUserId: string) {
  return toAccount(await prisma.admin_user.findFirstOrThrow({ where: { id: adminUserId, isDeleted: false }, select: ACCOUNT_FIELDS }));
}

export async function updateProfile(actor: PlatformUser, input: ProfileInput, meta: SessionMeta) {
  const row = await prisma.$transaction(async (tx) => {
    const updated = await tx.admin_user.update({ where: { id: actor.id, isDeleted: false }, data: input, select: ACCOUNT_FIELDS });
    await writeAuditLog({ actor, category: "USERS", action: "Updated their profile", targetType: "admin_user", targetId: actor.id, targetLabel: updated.email, metadata: { fields: Object.keys(input) }, meta }, tx);
    return updated;
  });
  return toAccount(row);
}

export async function updateNotifications(adminUserId: string, input: NotificationsInput) {
  const row = await prisma.admin_user.update({
    where: { id: adminUserId, isDeleted: false },
    data: { notifyAssigned: input.assigned, notifyDigest: input.digest, notifyUrgent: input.urgent },
    select: { notifyAssigned: true, notifyDigest: true, notifyUrgent: true },
  });
  return toNotifications(row);
}

export async function uploadAvatar(actor: PlatformUser, data: Buffer | undefined, meta: SessionMeta): Promise<string> {
  if (!data) throw new ValidationError("Choose a photo to upload.", "photo");
  const avatarUrl = await setAvatar(actor.id, data);
  await writeAuditLog({ actor, category: "USERS", action: "Changed their photo", targetType: "admin_user", targetId: actor.id, meta });
  return avatarUrl;
}

export async function deleteAvatar(actor: PlatformUser, meta: SessionMeta): Promise<void> {
  if (await removeAvatar(actor.id)) {
    await writeAuditLog({ actor, category: "USERS", action: "Removed their photo", targetType: "admin_user", targetId: actor.id, meta });
  }
}

// ---------------------------------------------------------------- two-step verification

/** A new secret, kept (encrypted) in Redis until the person proves their app has it. */
export async function startTwoFactorSetup(actor: PlatformUser) {
  const row = await prisma.admin_user.findFirstOrThrow({ where: { id: actor.id, isDeleted: false }, select: { twoFactorEnabled: true } });
  if (row.twoFactorEnabled) throw new ConflictError("Two-step verification is already on.", "TWO_FACTOR_ON");

  const setup = await newTotpSecret(actor.email);
  if (!(await redisService.set(setupKey(actor.id), { secret: encryptSecret(setup.secret) }, SETUP_SECONDS))) {
    throw new ApiError(503, "Two-step setup is unavailable right now. Please try again shortly.", "TWO_FACTOR_UNAVAILABLE");
  }
  return setup;
}

export async function enableTwoFactor(actor: PlatformUser, code: string, meta: SessionMeta) {
  const pending = await redisService.get<{ secret: string }>(setupKey(actor.id));
  if (!pending) throw new ValidationError("This setup has expired. Turn two-step on again to get a new code.", "code");
  if (!(await checkTotp(actor.id, decryptSecret(pending.secret), code))) throw new ValidationError(WRONG_CODE, "code");

  await prisma.$transaction(async (tx) => {
    await tx.admin_user.update({ where: { id: actor.id, isDeleted: false }, data: { twoFactorEnabled: true, twoFactorSecret: pending.secret }, select: { id: true } });
    await writeAuditLog({ actor, category: "ACCESS", action: "Turned on two-step verification", targetType: "admin_user", targetId: actor.id, meta }, tx);
  });
  await redisService.del(setupKey(actor.id));
  return { twoFactorEnabled: true };
}

/** Needs both the password and a current code, so a left-open session alone can't turn it off. */
export async function disableTwoFactor(actor: PlatformUser, password: string, code: string, meta: SessionMeta) {
  const row = await prisma.admin_user.findFirstOrThrow({
    where: { id: actor.id, isDeleted: false },
    select: { passwordHash: true, twoFactorEnabled: true, twoFactorSecret: true },
  });
  if (!row.twoFactorEnabled) return { twoFactorEnabled: false };
  if (!(await verifyPassword(password, row.passwordHash))) throw new ValidationError("Your password is incorrect.", "password");
  if (!(await checkTotp(actor.id, decryptSecret(row.twoFactorSecret), code))) throw new ValidationError(WRONG_CODE, "code");

  await prisma.$transaction(async (tx) => {
    await tx.admin_user.update({ where: { id: actor.id, isDeleted: false }, data: { twoFactorEnabled: false, twoFactorSecret: null }, select: { id: true } });
    await writeAuditLog({ actor, category: "ACCESS", action: "Turned off two-step verification", targetType: "admin_user", targetId: actor.id, meta }, tx);
  });
  return { twoFactorEnabled: false };
}

// ---------------------------------------------------------------- history

export interface PageQuery {
  page: number;
  pageSize: number;
}

export async function listLoginHistory(adminUserId: string, query: PageQuery) {
  const where = { adminUserId };
  const [rows, total] = await prisma.$transaction([
    prisma.admin_login_attempt.findMany({
      where,
      select: { id: true, attemptType: true, success: true, failureReason: true, causedBlock: true, ipAddress: true, userAgent: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.admin_login_attempt.count({ where }),
  ]);
  const items = rows.map(({ userAgent, ...row }) => ({ ...row, ...describeUserAgent(userAgent ?? undefined) }));
  return { items, total, page: query.page, pageSize: query.pageSize };
}

export async function listActivity(adminUserId: string, query: PageQuery) {
  const where = { actorId: adminUserId };
  const [items, total] = await prisma.$transaction([
    prisma.admin_audit_log.findMany({
      where,
      select: { id: true, category: true, action: true, targetType: true, targetLabel: true, failed: true, ipAddress: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.admin_audit_log.count({ where }),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize };
}
