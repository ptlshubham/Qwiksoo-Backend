import type { Prisma } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import type { AuthUser } from "../../types/auth.types";
import { logger } from "../../utils/logger";

/**
 * The ONLY code that decides whether a company user holds a permission.
 *
 * requirePermission / requireAnyPermission (server enforcement) and listGrantedPermissions
 * (what the portal reads to show menus and buttons) both go through grantsAmong() below.
 * Keep it that way: ZarklyX had two functions with different rules, so its UI could show a
 * menu the server then refused.
 *
 * Resolution, per permission:
 *   1. unknown or inactive name       -> denied (and logged once, so it is not silent)
 *   2. user DENY override (unexpired) -> denied, even for the owner role
 *   3. user ALLOW override            -> granted
 *   4. role.isOwner                   -> granted
 *   5. role has the permission        -> granted
 *   6. otherwise                      -> denied
 *
 * The role is only honoured if it belongs to the user's own company.
 */

const warnedUnknown = new Set<string>();

function warnUnknownNames(requested: string[], known: Set<string>): void {
  for (const name of requested) {
    if (known.has(name) || warnedUnknown.has(name)) continue;
    warnedUnknown.add(name);
    logger.error(
      `[rbac] permission "${name}" is not in the database - every check of it is denied. ` +
        "Seed it: docs/permissions/ADDING_A_PERMISSION.md"
    );
  }
}

async function grantsAmong(
  user: AuthUser,
  filter: Prisma.permissionWhereInput
): Promise<{ known: Set<string>; granted: Set<string> }> {
  const now = new Date();

  const [permissions, overrides, role] = await Promise.all([
    prisma.permission.findMany({ where: { ...filter, isActive: true }, select: { id: true, name: true } }),
    prisma.user_permission_override.findMany({
      where: { userId: user.id, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { permissionId: true, effect: true },
    }),
    user.roleId
      ? prisma.role.findFirst({
          where: { id: user.roleId, companyId: user.companyId, isDeleted: false },
          select: { isOwner: true, permissions: { select: { permissionId: true } } },
        })
      : Promise.resolve(null),
  ]);

  const overrideById = new Map(overrides.map((o) => [o.permissionId, o.effect]));
  const fromRole = new Set(role?.permissions.map((p) => p.permissionId) ?? []);

  const known = new Set<string>();
  const granted = new Set<string>();
  for (const permission of permissions) {
    known.add(permission.name);
    const override = overrideById.get(permission.id);
    if (override === "DENY") continue;
    if (override === "ALLOW" || role?.isOwner || fromRole.has(permission.id)) granted.add(permission.name);
  }
  return { known, granted };
}

/** True when the user holds at least one of the named permissions. */
export async function hasAnyPermission(user: AuthUser, names: string[]): Promise<boolean> {
  const { known, granted } = await grantsAmong(user, { name: { in: names } });
  warnUnknownNames(names, known);
  return names.some((name) => granted.has(name));
}

/** Every permission the user holds, sorted. What GET /auth/me returns to the portal. */
export async function listGrantedPermissions(user: AuthUser): Promise<string[]> {
  const { granted } = await grantsAmong(user, {});
  return [...granted].sort();
}
