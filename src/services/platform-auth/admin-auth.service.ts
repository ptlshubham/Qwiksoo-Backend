// Admin portal helpers shared by more than one superAdmin area (auth, team, security).
// Anything used by one area only belongs in that area's handler.
import type { Prisma, admin_audit_category, admin_session_end } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import type { PlatformUser, SessionMeta } from "../../utils/request-context";
import { newRefreshToken } from "../auth/token.service";
import * as redisService from "../redis/redis.service";
import { recheckStaffSockets } from "../socket/socket.service";

type Tx = Prisma.TransactionClient;

export type AuditActor = Pick<PlatformUser, "id" | "name" | "roleName">;

export interface AuditEntry {
  actor: AuditActor | null;
  category: admin_audit_category;
  action: string;
  targetType?: string;
  targetId?: string;
  targetLabel?: string;
  failed?: boolean;
  metadata?: Prisma.InputJsonValue;
  meta?: SessionMeta;
}

export async function writeAuditLog(entry: AuditEntry, tx: Tx = prisma): Promise<void> {
  await tx.admin_audit_log.create({
    data: {
      actorId: entry.actor?.id ?? null,
      actorName: entry.actor?.name ?? "System",
      actorRole: entry.actor?.roleName ?? "",
      category: entry.category,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      targetLabel: entry.targetLabel,
      failed: entry.failed ?? false,
      metadata: entry.metadata,
      ipAddress: entry.meta?.ip,
      userAgent: entry.meta?.userAgent,
    },
    select: { id: true },
  });
}

export interface SessionFilter {
  id?: string;
  sessionJti?: string;
  adminUserId?: string;
  exceptSessionJti?: string;
}

/**
 * Ends matching open sessions: their access tokens stop at once and refresh tokens are revoked.
 * With a `tx`, call recheckStaffSockets() once it is committed, so their open sockets close too.
 */
export async function endAdminSessions(filter: SessionFilter, reason: admin_session_end, tx?: Tx): Promise<number> {
  if (!tx) {
    const ended = await prisma.$transaction((inner) => endAdminSessions(filter, reason, inner));
    if (ended) recheckStaffSockets(filter.adminUserId);
    return ended;
  }

  const sessions = await tx.admin_login_history.findMany({
    where: {
      logoutTime: null,
      id: filter.id,
      adminUserId: filter.adminUserId,
      tokenId: filter.sessionJti ?? (filter.exceptSessionJti ? { not: filter.exceptSessionJti } : undefined),
    },
    select: { tokenId: true },
  });
  const jtis = sessions.map((s) => s.tokenId);
  if (jtis.length === 0) return 0;

  const now = new Date();
  await tx.admin_login_history.updateMany({
    where: { tokenId: { in: jtis }, logoutTime: null },
    data: { logoutTime: now, endReason: reason },
  });
  await tx.admin_refresh_token.updateMany({ where: { sessionJti: { in: jtis }, revokedAt: null }, data: { revokedAt: now } });
  return jtis.length;
}

export interface SessionListQuery {
  adminUserId?: string;
  page: number;
  pageSize: number;
}

/** Open sessions that can still refresh, newest activity first. */
export async function listAdminSessions(query: SessionListQuery) {
  const where: Prisma.admin_login_historyWhereInput = {
    logoutTime: null,
    adminUserId: query.adminUserId,
    adminUser: { isDeleted: false },
    refreshTokens: { some: { revokedAt: null, rotatedAt: null, expiresAt: { gt: new Date() } } },
  };
  const [items, total] = await prisma.$transaction([
    prisma.admin_login_history.findMany({
      where,
      select: {
        id: true,
        tokenId: true,
        loginTime: true,
        lastActiveAt: true,
        ipAddress: true,
        device: true,
        browser: true,
        location: true,
        adminUser: { select: { id: true, name: true, role: { select: { name: true } } } },
      },
      orderBy: { lastActiveAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.admin_login_history.count({ where }),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize };
}

// "<adminUserId>.<random>": the id finds the Redis key, the random part is checked against its hash.
export const newUserToken = (adminUserId: string): string => `${adminUserId}.${newRefreshToken()}`;

export const inviteKey = (adminUserId: string): string => `admin-invite:${adminUserId}`;

export async function cancelInvite(adminUserId: string): Promise<void> {
  await redisService.del(inviteKey(adminUserId));
}

/** "Windows" / "Chrome 131" from a user agent, for session and sign-in lists. */
export function describeUserAgent(userAgent = ""): { device: string | null; browser: string | null } {
  const devices: Array<[RegExp, string]> = [
    [/iPhone/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/Windows/, "Windows"],
    [/Mac OS X/, "Mac"],
    [/Linux/, "Linux"],
  ];
  // Order matters: Edge and Opera also send "Chrome/", and Chrome also sends "Safari/".
  const browsers: Array<[string, string]> = [
    ["Edg", "Edge"],
    ["OPR", "Opera"],
    ["Firefox", "Firefox"],
    ["Chrome", "Chrome"],
    ["Version", "Safari"],
  ];
  const device = devices.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
  for (const [token, label] of browsers) {
    const match = new RegExp(`${token}/(\\d+)`).exec(userAgent);
    if (match) return { device, browser: `${label} ${match[1]}` };
  }
  return { device, browser: null };
}
