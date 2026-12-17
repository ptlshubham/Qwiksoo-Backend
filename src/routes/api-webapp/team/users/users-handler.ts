import type { Prisma } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { hashPassword } from "../../../../services/auth/password.service";
import { endAllSessionsForUser } from "../../../../services/auth/session.service";
import { BusinessLogicError, NotFoundError, ValidationError } from "../../../../utils/api-errors";
import type { CreateUserBody, ListUsersQuery, UpdateUserBody } from "../../../../validations/team/users.validation";

/**
 * REFERENCE MODULE - copy this shape for every tenant feature.
 *
 *   - Every function takes `companyId` first, and every query and write filters by it AND by
 *     isDeleted: false. The route passes currentUser(req).companyId - never a request field.
 *   - Writes are scoped in the `where` itself: update({ where: { id, companyId } }). A row from
 *     another company matches nothing, Prisma throws P2025, the error handler answers 404.
 *   - An id the caller chose for a relation (roleId here) is checked against the company too.
 *   - Responses select explicit fields. passwordHash never leaves this file.
 *   - Multi-row writes run in one $transaction.
 */

const PUBLIC_USER_FIELDS = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  isActive: true,
  createdAt: true,
  role: { select: { id: true, name: true } },
} satisfies Prisma.userSelect;

/** A relation id from the request is caller-controlled: it must belong to this company too. */
async function assertRoleInCompany(companyId: string, roleId: string): Promise<void> {
  const role = await prisma.role.findFirst({
    where: { id: roleId, companyId, isDeleted: false },
    select: { id: true },
  });
  if (!role) throw new ValidationError("Role not found", "roleId");
}

export async function listUsers(companyId: string, query: ListUsersQuery) {
  const where: Prisma.userWhereInput = {
    companyId,
    isDeleted: false,
    ...(query.search
      ? {
          OR: [
            { email: { contains: query.search, mode: "insensitive" } },
            { firstName: { contains: query.search, mode: "insensitive" } },
            { lastName: { contains: query.search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [items, total] = await prisma.$transaction([
    prisma.user.findMany({
      where,
      select: PUBLIC_USER_FIELDS,
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.user.count({ where }),
  ]);

  return { items, total, page: query.page, pageSize: query.pageSize };
}

export async function getUser(companyId: string, id: string) {
  const user = await prisma.user.findFirst({
    where: { id, companyId, isDeleted: false },
    select: PUBLIC_USER_FIELDS,
  });
  if (!user) throw new NotFoundError("User not found");
  return user;
}

export async function createUser(companyId: string, input: CreateUserBody) {
  if (input.roleId) await assertRoleInCompany(companyId, input.roleId);

  // A taken email is a unique violation (P2002), answered as 409 by the error handler.
  return prisma.user.create({
    data: {
      companyId,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      roleId: input.roleId,
      passwordHash: await hashPassword(input.password),
    },
    select: PUBLIC_USER_FIELDS,
  });
}

export async function updateUser(companyId: string, actorId: string, id: string, input: UpdateUserBody) {
  if (id === actorId && input.isActive === false) {
    throw new BusinessLogicError("You cannot deactivate your own account.");
  }
  if (id === actorId && input.roleId !== undefined) {
    throw new BusinessLogicError("You cannot change your own role.");
  }
  if (input.roleId) await assertRoleInCompany(companyId, input.roleId);

  return prisma.user.update({
    where: { id, companyId, isDeleted: false },
    data: input,
    select: PUBLIC_USER_FIELDS,
  });
}

export async function deleteUser(companyId: string, actorId: string, id: string): Promise<void> {
  if (id === actorId) throw new BusinessLogicError("You cannot remove your own account.");

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id, companyId, isDeleted: false },
      data: { isDeleted: true, isActive: false, deletedAt: new Date() },
    });
    await endAllSessionsForUser(id, tx);
  });
}
