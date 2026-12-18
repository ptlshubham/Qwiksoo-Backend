import type { Prisma, admin_attempt_type, admin_audit_category, admin_block_subject } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { endAdminSessions, writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { BusinessLogicError, ForbiddenError, NotFoundError } from "../../../../utils/api-errors";

export const MAX_BLOCK_MINUTES = 365 * 24 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const activeBlockWhere = (): Prisma.admin_block_listWhereInput => ({
  unblockedAt: null,
  OR: [{ blockedUntil: null }, { blockedUntil: { gt: new Date() } }],
});

const PERSON = { select: { id: true, name: true } } as const;

const BLOCK_FIELDS = {
  id: true,
  subjectType: true,
  subjectValue: true,
  reason: true,
  failedCount: true,
  blockedUntil: true,
  unblockedAt: true,
  createdAt: true,
  adminUser: PERSON,
  blockedBy: PERSON,
  unblockedBy: PERSON,
} satisfies Prisma.admin_block_listSelect;

type BlockRow = Prisma.admin_block_listGetPayload<{ select: typeof BLOCK_FIELDS }>;

const toBlock = (row: BlockRow) => ({
  ...row,
  isActive: !row.unblockedAt && (!row.blockedUntil || row.blockedUntil.getTime() > Date.now()),
});

const page = (query: { page: number; pageSize: number }) => ({ skip: (query.page - 1) * query.pageSize, take: query.pageSize });

const createdBetween = (from?: Date, to?: Date): Prisma.DateTimeFilter | undefined =>
  from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;

// ---------------------------------------------------------------- overview

export async function getSecurityOverview() {
  const now = Date.now();
  const [staffTotal, staffWith2fa, failedSignInsLast24h, failedSignInsPrevious24h, activeBlocks] = await prisma.$transaction([
    prisma.admin_user.count({ where: { isDeleted: false, status: "ACTIVE" } }),
    prisma.admin_user.count({ where: { isDeleted: false, status: "ACTIVE", twoFactorEnabled: true } }),
    prisma.admin_login_attempt.count({ where: { success: false, createdAt: { gte: new Date(now - DAY_MS) } } }),
    prisma.admin_login_attempt.count({
      where: { success: false, createdAt: { gte: new Date(now - 2 * DAY_MS), lt: new Date(now - DAY_MS) } },
    }),
    prisma.admin_block_list.count({ where: activeBlockWhere() }),
  ]);
  return { staffTotal, staffWith2fa, failedSignInsLast24h, failedSignInsPrevious24h, activeBlocks };
}

// ---------------------------------------------------------------- sessions

export function endSessionById(id: string, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  return prisma.$transaction(async (tx) => {
    if ((await endAdminSessions({ id }, "REVOKED", tx)) === 0) throw new NotFoundError("Session not found");
    await writeAuditLog({ actor, category: "ACCESS", action: "Ended a session", targetType: "admin_login_history", targetId: id, meta }, tx);
  });
}

/** Signs out every session on the portal except the caller's own. */
export function endOtherSessions(currentJti: string, actor: PlatformUser, meta: SessionMeta): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const ended = await endAdminSessions({ exceptSessionJti: currentJti }, "REVOKED", tx);
    await writeAuditLog({ actor, category: "ACCESS", action: "Ended all other sessions", metadata: { ended }, meta }, tx);
    return ended;
  });
}

// ---------------------------------------------------------------- login attempts

export interface LoginAttemptQuery {
  page: number;
  pageSize: number;
  attemptType?: admin_attempt_type;
  success?: boolean;
  search?: string;
  from?: Date;
  to?: Date;
}

export async function listLoginAttempts(query: LoginAttemptQuery) {
  const where: Prisma.admin_login_attemptWhereInput = {
    attemptType: query.attemptType,
    success: query.success,
    createdAt: createdBetween(query.from, query.to),
    ...(query.search
      ? { OR: [{ email: { contains: query.search, mode: "insensitive" } }, { ipAddress: { contains: query.search } }] }
      : {}),
  };
  const [items, total] = await prisma.$transaction([
    prisma.admin_login_attempt.findMany({
      where,
      select: {
        id: true,
        email: true,
        attemptType: true,
        success: true,
        failureReason: true,
        attemptNo: true,
        causedBlock: true,
        ipAddress: true,
        userAgent: true,
        createdAt: true,
        adminUser: PERSON,
      },
      orderBy: { createdAt: "desc" },
      ...page(query),
    }),
    prisma.admin_login_attempt.count({ where }),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize };
}

// ---------------------------------------------------------------- block list

export interface BlockQuery {
  page: number;
  pageSize: number;
  active?: boolean;
  subjectType?: admin_block_subject;
}

export async function listBlocks(query: BlockQuery) {
  const now = new Date();
  const where: Prisma.admin_block_listWhereInput = {
    subjectType: query.subjectType,
    ...(query.active === true ? activeBlockWhere() : {}),
    ...(query.active === false ? { OR: [{ unblockedAt: { not: null } }, { blockedUntil: { lte: now } }] } : {}),
  };
  const [rows, total] = await prisma.$transaction([
    prisma.admin_block_list.findMany({ where, select: BLOCK_FIELDS, orderBy: { createdAt: "desc" }, ...page(query) }),
    prisma.admin_block_list.count({ where }),
  ]);
  return { items: rows.map(toBlock), total, page: query.page, pageSize: query.pageSize };
}

export interface ManualBlockInput {
  subjectType: admin_block_subject;
  subjectValue: string;
  /** Null = until someone unblocks. */
  minutes: number | null;
}

/** Blocking a person also ends their sessions. Nobody can block themselves; only a super admin can block one. */
export async function createManualBlock(input: ManualBlockInput, actor: PlatformUser, meta: SessionMeta) {
  let adminUserId: string | null = null;
  if (input.subjectType === "USER") {
    const target = await prisma.admin_user.findFirst({
      where: { id: input.subjectValue, isDeleted: false },
      select: { id: true, role: { select: { isLocked: true } } },
    });
    if (!target) throw new NotFoundError("Employee not found");
    if (target.id === actor.id) throw new BusinessLogicError("You cannot block yourself.");
    if (target.role.isLocked && !actor.isSuperAdmin) {
      throw new ForbiddenError("Only a super admin can block a super admin.", "PERMISSION_DENIED");
    }
    adminUserId = target.id;
  }
  if (input.subjectType === "EMAIL" && input.subjectValue === actor.email) {
    throw new BusinessLogicError("You cannot block yourself.");
  }

  const row = await prisma.$transaction(async (tx) => {
    const block = await tx.admin_block_list.create({
      data: {
        subjectType: input.subjectType,
        subjectValue: input.subjectValue,
        adminUserId,
        reason: "MANUAL",
        blockedUntil: input.minutes ? new Date(Date.now() + input.minutes * 60_000) : null,
        blockedById: actor.id,
      },
      select: BLOCK_FIELDS,
    });
    if (adminUserId) await endAdminSessions({ adminUserId }, "REVOKED", tx);
    await writeAuditLog(
      {
        actor,
        category: "ACCESS",
        action: `Blocked ${input.subjectType.toLowerCase()}`,
        targetType: input.subjectType,
        targetId: block.id,
        targetLabel: input.subjectValue,
        meta,
      },
      tx
    );
    return block;
  });
  return toBlock(row);
}

export function liftBlock(id: string, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  return prisma.$transaction(async (tx) => {
    const lifted = await tx.admin_block_list.updateMany({
      where: { id, unblockedAt: null },
      data: { unblockedAt: new Date(), unblockedById: actor.id },
    });
    if (lifted.count === 0) throw new NotFoundError("Block not found, or already lifted");
    await writeAuditLog({ actor, category: "ACCESS", action: "Lifted a block", targetType: "admin_block_list", targetId: id, meta }, tx);
  });
}

// ---------------------------------------------------------------- audit log

export interface AuditQuery {
  page: number;
  pageSize: number;
  category?: admin_audit_category;
  actorId?: string;
  failed?: boolean;
  search?: string;
  from?: Date;
  to?: Date;
}

export async function listAuditLog(query: AuditQuery) {
  const where: Prisma.admin_audit_logWhereInput = {
    category: query.category,
    actorId: query.actorId,
    failed: query.failed,
    createdAt: createdBetween(query.from, query.to),
    ...(query.search
      ? {
          OR: [
            { action: { contains: query.search, mode: "insensitive" } },
            { actorName: { contains: query.search, mode: "insensitive" } },
            { targetLabel: { contains: query.search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  const [items, total] = await prisma.$transaction([
    prisma.admin_audit_log.findMany({
      where,
      select: {
        id: true,
        actorId: true,
        actorName: true,
        actorRole: true,
        category: true,
        action: true,
        targetType: true,
        targetId: true,
        targetLabel: true,
        failed: true,
        metadata: true,
        ipAddress: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      ...page(query),
    }),
    prisma.admin_audit_log.count({ where }),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize };
}
