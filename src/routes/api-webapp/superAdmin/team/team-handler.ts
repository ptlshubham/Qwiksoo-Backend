import type { Prisma, admin_department, admin_user_status } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { env } from "../../../../config/env";
import { listAdminPermissions } from "../../../../middleware/platform-auth.middleware";
import { hashToken } from "../../../../services/auth/token.service";
import { queueTemplateEmail } from "../../../../services/mail/email-queue.service";
import {
  endAdminSessions,
  inviteKey,
  newUserToken,
  writeAuditLog,
} from "../../../../services/platform-auth/admin-auth.service";
import * as redisService from "../../../../services/redis/redis.service";
import { fileUrl } from "../../../../services/storage/storage.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { ApiError, BusinessLogicError, ForbiddenError, NotFoundError, ValidationError } from "../../../../utils/api-errors";
import { logger } from "../../../../utils/logger";

export const INVITE_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

// Members counted on a role: everyone who can or soon can sign in with it.
const MEMBER_WHERE = { isDeleted: false, status: { not: "SUSPENDED" } } satisfies Prisma.admin_userWhereInput;

const ROLE_FIELDS = {
  id: true,
  name: true,
  description: true,
  isLocked: true,
  updatedAt: true,
  permissions: { where: { permission: { isActive: true } }, select: { permission: { select: { name: true } } } },
  _count: { select: { users: { where: MEMBER_WHERE } } },
} satisfies Prisma.admin_roleSelect;

type RoleRow = Prisma.admin_roleGetPayload<{ select: typeof ROLE_FIELDS }>;

const EMPLOYEE_FIELDS = {
  id: true,
  name: true,
  email: true,
  phone: true,
  avatarKey: true,
  jobTitle: true,
  department: true,
  status: true,
  twoFactorEnabled: true,
  lastActiveAt: true,
  createdAt: true,
  role: { select: { id: true, name: true, isLocked: true } },
  invitedBy: { select: { id: true, name: true } },
} satisfies Prisma.admin_userSelect;

type EmployeeRow = Prisma.admin_userGetPayload<{ select: typeof EMPLOYEE_FIELDS }>;
export type Employee = Omit<EmployeeRow, "avatarKey"> & { avatarUrl: string | null };

// The database keeps the file key; the API answers with its link.
const toEmployee = ({ avatarKey, ...row }: EmployeeRow): Employee => ({ ...row, avatarUrl: fileUrl(avatarKey) });

async function activePermissionNames(): Promise<string[]> {
  const rows = await prisma.admin_permission.findMany({ where: { isActive: true }, select: { name: true }, orderBy: { name: "asc" } });
  return rows.map((row) => row.name);
}

// The locked role holds every permission, whatever rows it has.
const toRole = (row: RoleRow, allNames: string[]) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  isLocked: row.isLocked,
  permissions: row.isLocked ? allNames : row.permissions.map((p) => p.permission.name).sort(),
  memberCount: row._count.users,
  updatedAt: row.updatedAt,
});

export type Role = ReturnType<typeof toRole>;

// ---------------------------------------------------------------- permissions

export function listPermissions() {
  return prisma.admin_permission.findMany({
    where: { isActive: true },
    select: { id: true, name: true, module: true, resource: true, action: true, description: true },
    orderBy: [{ module: "asc" }, { resource: "asc" }, { action: "asc" }],
  });
}

/** Ids for the names. Unknown names are refused; so is any name the actor doesn't hold (no escalation). */
export async function permissionIdsFor(actor: PlatformUser, names: string[]): Promise<string[]> {
  const unique = [...new Set(names)];
  const found = await prisma.admin_permission.findMany({ where: { name: { in: unique }, isActive: true }, select: { id: true, name: true } });
  const unknown = unique.find((name) => !found.some((row) => row.name === name));
  if (unknown) throw new ValidationError(`Unknown permission: ${unknown}`, "permissions");

  if (!actor.isSuperAdmin) {
    const held = new Set(await listAdminPermissions(actor));
    if (unique.some((name) => !held.has(name))) {
      throw new ForbiddenError("You can only give permissions you hold yourself.", "PERMISSION_DENIED");
    }
  }
  return found.map((row) => row.id);
}

// ---------------------------------------------------------------- roles

export async function listRoles(): Promise<Role[]> {
  const [rows, allNames] = await Promise.all([
    prisma.admin_role.findMany({ where: { isDeleted: false }, select: ROLE_FIELDS, orderBy: [{ isLocked: "desc" }, { name: "asc" }] }),
    activePermissionNames(),
  ]);
  return rows.map((row) => toRole(row, allNames));
}

export async function getRole(id: string): Promise<Role | null> {
  const row = await prisma.admin_role.findFirst({ where: { id, isDeleted: false }, select: ROLE_FIELDS });
  if (!row) return null;
  return toRole(row, row.isLocked ? await activePermissionNames() : []);
}

/** A role that exists and is not the locked one. */
export async function editableRole(id: string): Promise<Role> {
  const role = await getRole(id);
  if (!role) throw new NotFoundError("Role not found");
  if (role.isLocked) throw new BusinessLogicError("The Super admin role can't be changed.");
  return role;
}

/** A role the actor may give someone: only a super admin can hand out the locked role. */
export async function assignableRole(actor: PlatformUser, roleId: string): Promise<Role> {
  const role = await getRole(roleId);
  if (!role) throw new ValidationError("Role not found", "roleId");
  if (role.isLocked && !actor.isSuperAdmin) {
    throw new ForbiddenError("Only a super admin can give someone the Super admin role.", "PERMISSION_DENIED");
  }
  return role;
}

export async function isRoleNameTaken(name: string, exceptId?: string): Promise<boolean> {
  const row = await prisma.admin_role.findFirst({
    where: { isDeleted: false, name: { equals: name, mode: "insensitive" }, id: exceptId ? { not: exceptId } : undefined },
    select: { id: true },
  });
  return row !== null;
}

export function countRoleMembers(roleId: string): Promise<number> {
  return prisma.admin_user.count({ where: { roleId, isDeleted: false } });
}

export async function createRole(
  input: { name: string; description: string; permissionIds: string[] },
  actor: PlatformUser,
  meta: SessionMeta
): Promise<Role> {
  const id = await prisma.$transaction(async (tx) => {
    const role = await tx.admin_role.create({
      data: {
        name: input.name,
        description: input.description,
        permissions: { create: input.permissionIds.map((permissionId) => ({ permissionId })) },
      },
      select: { id: true, name: true },
    });
    await writeAuditLog(
      { actor, category: "ACCESS", action: "Created role", targetType: "admin_role", targetId: role.id, targetLabel: role.name, meta },
      tx
    );
    return role.id;
  });
  return (await getRole(id)) as Role;
}

export async function updateRole(
  id: string,
  data: { name?: string; description?: string },
  actor: PlatformUser,
  meta: SessionMeta
): Promise<Role> {
  await prisma.$transaction(async (tx) => {
    const role = await tx.admin_role.update({ where: { id, isDeleted: false }, data, select: { name: true } });
    await writeAuditLog(
      { actor, category: "ACCESS", action: "Updated role", targetType: "admin_role", targetId: id, targetLabel: role.name, metadata: { fields: Object.keys(data) }, meta },
      tx
    );
  });
  return (await getRole(id)) as Role;
}

export async function setRolePermissions(id: string, permissionIds: string[], actor: PlatformUser, meta: SessionMeta): Promise<Role> {
  await prisma.$transaction(async (tx) => {
    await tx.admin_role_permission.deleteMany({ where: { roleId: id } });
    await tx.admin_role_permission.createMany({ data: permissionIds.map((permissionId) => ({ roleId: id, permissionId })) });
    const role = await tx.admin_role.update({ where: { id, isDeleted: false }, data: { updatedAt: new Date() }, select: { name: true } });
    await writeAuditLog(
      {
        actor,
        category: "ACCESS",
        action: "Changed role permissions",
        targetType: "admin_role",
        targetId: id,
        targetLabel: role.name,
        metadata: { permissionCount: permissionIds.length },
        meta,
      },
      tx
    );
  });
  return (await getRole(id)) as Role;
}

/** Soft delete. The name gets a suffix so a new role can reuse it. */
export async function deleteRole(role: Role, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.admin_role.update({
      where: { id: role.id, isDeleted: false },
      data: { isDeleted: true, name: `${role.name.slice(0, 70)} (deleted ${role.id.slice(0, 8)})` },
      select: { id: true },
    });
    await writeAuditLog(
      { actor, category: "ACCESS", action: "Deleted role", targetType: "admin_role", targetId: role.id, targetLabel: role.name, meta },
      tx
    );
  });
}

// ---------------------------------------------------------------- employees

export interface EmployeeListQuery {
  page: number;
  pageSize: number;
  search?: string;
  status?: admin_user_status;
  roleId?: string;
  department?: admin_department;
}

export async function listEmployees(query: EmployeeListQuery) {
  const where: Prisma.admin_userWhereInput = {
    isDeleted: false,
    status: query.status,
    roleId: query.roleId,
    department: query.department,
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: "insensitive" } },
            { email: { contains: query.search, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  const [items, total] = await prisma.$transaction([
    prisma.admin_user.findMany({
      where,
      select: EMPLOYEE_FIELDS,
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.admin_user.count({ where }),
  ]);
  return { items: items.map(toEmployee), total, page: query.page, pageSize: query.pageSize };
}

export async function getEmployee(id: string): Promise<Employee> {
  const employee = await prisma.admin_user.findFirst({ where: { id, isDeleted: false }, select: EMPLOYEE_FIELDS });
  if (!employee) throw new NotFoundError("Employee not found");
  return toEmployee(employee);
}

/** An employee the actor may change: only a super admin can change a super admin. */
export async function manageableEmployee(actor: PlatformUser, id: string): Promise<Employee> {
  const employee = await getEmployee(id);
  if (employee.role.isLocked && !actor.isSuperAdmin) {
    throw new ForbiddenError("Only a super admin can change a super admin.", "PERMISSION_DENIED");
  }
  return employee;
}

/** Refuses a change that would leave no active super admin. */
export async function assertKeepsASuperAdmin(employee: Employee): Promise<void> {
  if (!employee.role.isLocked || employee.status !== "ACTIVE") return;
  const others = await prisma.admin_user.count({
    where: { id: { not: employee.id }, isDeleted: false, status: "ACTIVE", role: { isLocked: true } },
  });
  if (others === 0) throw new BusinessLogicError("Keep at least one active super admin.");
}

export function findEmployeeByEmail(email: string) {
  return prisma.admin_user.findUnique({ where: { email }, select: { id: true, isDeleted: true } });
}

export interface InviteInput {
  name: string;
  email: string;
  roleId: string;
  department: admin_department;
  phone?: string | null;
  jobTitle?: string | null;
}

/** A removed person with the same email is brought back as a new invite. */
export function createInvitedEmployee(input: InviteInput, restoreId: string | null, actor: PlatformUser, meta: SessionMeta): Promise<Employee> {
  return prisma.$transaction(async (tx) => {
    const data = {
      name: input.name,
      email: input.email,
      roleId: input.roleId,
      department: input.department,
      phone: input.phone ?? null,
      jobTitle: input.jobTitle ?? null,
      status: "INVITED" as const,
      passwordHash: null,
      invitedById: actor.id,
    };
    const employee = restoreId
      ? await tx.admin_user.update({
          where: { id: restoreId },
          data: { ...data, isDeleted: false, deletedAt: null, twoFactorEnabled: false, twoFactorSecret: null, passwordChangedAt: null, lastActiveAt: null },
          select: EMPLOYEE_FIELDS,
        })
      : await tx.admin_user.create({ data, select: EMPLOYEE_FIELDS });
    await writeAuditLog(
      { actor, category: "USERS", action: "Invited employee", targetType: "admin_user", targetId: employee.id, targetLabel: employee.email, meta },
      tx
    );
    return toEmployee(employee);
  });
}

export interface EmployeeUpdate {
  name?: string;
  phone?: string | null;
  jobTitle?: string | null;
  department?: admin_department;
  roleId?: string;
}

export function updateEmployee(id: string, data: EmployeeUpdate, actor: PlatformUser, meta: SessionMeta): Promise<Employee> {
  return prisma.$transaction(async (tx) => {
    const employee = await tx.admin_user.update({ where: { id, isDeleted: false }, data, select: EMPLOYEE_FIELDS });
    await writeAuditLog(
      {
        actor,
        category: "USERS",
        action: data.roleId ? `Changed role to ${employee.role.name}` : "Updated employee",
        targetType: "admin_user",
        targetId: id,
        targetLabel: employee.email,
        metadata: { fields: Object.keys(data) },
        meta,
      },
      tx
    );
    return toEmployee(employee);
  });
}

/** Suspending also ends every session the person has. */
export function setEmployeeStatus(id: string, status: "ACTIVE" | "SUSPENDED", actor: PlatformUser, meta: SessionMeta): Promise<Employee> {
  return prisma.$transaction(async (tx) => {
    const employee = await tx.admin_user.update({ where: { id, isDeleted: false }, data: { status }, select: EMPLOYEE_FIELDS });
    if (status === "SUSPENDED") await endAdminSessions({ adminUserId: id }, "REVOKED", tx);
    await writeAuditLog(
      {
        actor,
        category: "USERS",
        action: status === "SUSPENDED" ? "Suspended employee" : "Restored employee",
        targetType: "admin_user",
        targetId: id,
        targetLabel: employee.email,
        meta,
      },
      tx
    );
    return toEmployee(employee);
  });
}

export async function deleteEmployee(employee: Employee, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.admin_user.update({
      where: { id: employee.id, isDeleted: false },
      data: { isDeleted: true, deletedAt: new Date() },
      select: { id: true },
    });
    await endAdminSessions({ adminUserId: employee.id }, "REVOKED", tx);
    await writeAuditLog(
      { actor, category: "USERS", action: "Removed employee", targetType: "admin_user", targetId: employee.id, targetLabel: employee.email, meta },
      tx
    );
  });
}

/** Emails a fresh invite link. A new invite replaces the old one. */
export async function sendAdminInvite(person: { id: string; name: string; email: string }): Promise<void> {
  const token = newUserToken(person.id);
  const saved = await redisService.set(inviteKey(person.id), { tokenHash: hashToken(token) }, INVITE_EXPIRY_SECONDS);
  if (!saved) throw new ApiError(503, "Invites are unavailable right now. Please try again shortly.", "INVITE_UNAVAILABLE");

  const link = `${env.ADMIN_PORTAL_URL}/accept-invite?token=${encodeURIComponent(token)}`;
  // No mail is delivered in development, so print the link for whoever sends it by hand.
  if (env.NODE_ENV === "development") {
    logger.info(`[invite] development only - send this link to ${person.email}: ${link}`);
  }
  const vars = { name: person.name, invite_link: link, days: String(Math.round(INVITE_EXPIRY_SECONDS / 86_400)) };
  await queueTemplateEmail("admin-invite", person.email, vars, { validForSeconds: INVITE_EXPIRY_SECONDS });
}
