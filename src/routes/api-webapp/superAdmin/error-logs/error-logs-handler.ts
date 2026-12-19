import type { Prisma, sys_error_severity, sys_error_source, sys_error_status } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import { notifyChanged } from "../../../../services/socket/socket.service";
import { NotFoundError } from "../../../../utils/api-errors";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";

export interface ErrorLogQuery {
  page: number;
  pageSize: number;
  severity?: sys_error_severity;
  status?: sys_error_status;
  source?: sys_error_source;
  search?: string;
  sort: "priority" | "lastSeen" | "count" | "firstSeen";
}

const LIST_FIELDS = {
  id: true,
  severity: true,
  source: true,
  errorType: true,
  message: true,
  location: true,
  count: true,
  status: true,
  firstSeenAt: true,
  lastSeenAt: true,
  resolvedAt: true,
  resolvedByName: true,
} satisfies Prisma.sys_error_logSelect;

const DETAIL_FIELDS = { ...LIST_FIELDS, stack: true, context: true } satisfies Prisma.sys_error_logSelect;

// The enums are declared open first and worst first. `id` keeps pages stable when the rest is equal.
const ORDER: Record<ErrorLogQuery["sort"], Prisma.sys_error_logOrderByWithRelationInput[]> = {
  priority: [{ status: "asc" }, { severity: "asc" }, { count: "desc" }, { lastSeenAt: "desc" }, { id: "asc" }],
  lastSeen: [{ lastSeenAt: "desc" }, { id: "asc" }],
  count: [{ count: "desc" }, { id: "asc" }],
  firstSeen: [{ firstSeenAt: "desc" }, { id: "asc" }],
};

type ErrorLogRow = Prisma.sys_error_logGetPayload<{ select: typeof DETAIL_FIELDS }>;

const auditErrorLog = (tx: Prisma.TransactionClient, row: ErrorLogRow, action: string, actor: PlatformUser, meta: SessionMeta) =>
  writeAuditLog(
    {
      actor,
      category: "SETTINGS",
      action,
      targetType: "error_log",
      targetId: row.id,
      targetLabel: `${row.errorType}: ${row.message}`.slice(0, 255),
      meta,
    },
    tx
  );

async function findErrorLog(id: string, tx: Prisma.TransactionClient = prisma): Promise<ErrorLogRow> {
  const row = await tx.sys_error_log.findUnique({ where: { id }, select: DETAIL_FIELDS });
  if (!row) throw new NotFoundError("Error log not found");
  return row;
}

export const getErrorLog = (id: string) => findErrorLog(id);

export async function getErrorLogStats() {
  const groups = await prisma.sys_error_log.groupBy({ by: ["status", "severity"], _count: { _all: true } });
  const open = { CRITICAL: 0, MAJOR: 0, MINOR: 0 };
  let totalResolved = 0;
  for (const group of groups) {
    if (group.status === "OPEN") open[group.severity] = group._count._all;
    else totalResolved += group._count._all;
  }
  return { open, totalOpen: open.CRITICAL + open.MAJOR + open.MINOR, totalResolved };
}

export async function listErrorLogs({ page, pageSize, severity, status, source, search, sort }: ErrorLogQuery) {
  const contains = { contains: search, mode: "insensitive" as const };
  const where: Prisma.sys_error_logWhereInput = {
    severity,
    status,
    source,
    ...(search && { OR: [{ message: contains }, { errorType: contains }, { location: contains }] }),
  };
  const [items, total] = await Promise.all([
    prisma.sys_error_log.findMany({ where, select: LIST_FIELDS, orderBy: ORDER[sort], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.sys_error_log.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

export async function resolveErrorLog(id: string, actor: PlatformUser, meta: SessionMeta) {
  const resolved = await prisma.$transaction(async (tx) => {
    const found = await findErrorLog(id, tx);
    if (found.status === "RESOLVED") return found;
    const row = await tx.sys_error_log.update({
      where: { id },
      data: { status: "RESOLVED", resolvedAt: new Date(), resolvedByName: actor.name },
      select: DETAIL_FIELDS,
    });
    await auditErrorLog(tx, row, "Resolved an error", actor, meta);
    return row;
  });
  notifyChanged("errorLogs");
  return resolved;
}

export async function deleteErrorLog(id: string, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Already gone: P2025, answered as 404.
    const row = await tx.sys_error_log.delete({ where: { id }, select: DETAIL_FIELDS });
    await auditErrorLog(tx, row, "Deleted an error log", actor, meta);
  });
  notifyChanged("errorLogs");
}
