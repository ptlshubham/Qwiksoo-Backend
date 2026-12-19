import type { Prisma } from "@prisma/client";
import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import prisma from "../config/dbPrisma";
import {
  verifyPlatformAccessToken,
  type PlatformTokenClaims,
} from "../services/platform-auth/platform-token.service";
import * as redisService from "../services/redis/redis.service";
import { recheckStaffSockets } from "../services/socket/socket.service";
import { ForbiddenError, UnauthorizedError } from "../utils/api-errors";
import { logger } from "../utils/logger";
import { currentPlatformUser, type PlatformUser } from "../utils/request-context";

const PERMISSION_CACHE_SECONDS = 300;
const LAST_ACTIVE_WRITE_MS = 60_000;
const permissionsKey = (adminUserId: string) => `admin-permissions:${adminUserId}`;

function verifyBearer(token: string): PlatformTokenClaims {
  try {
    return verifyPlatformAccessToken(token);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) throw new UnauthorizedError("Token expired or invalid");
    throw error;
  }
}

const USER_FIELDS = {
  id: true,
  email: true,
  name: true,
  status: true,
  isDeleted: true,
  role: { select: { id: true, name: true, isLocked: true } },
} satisfies Prisma.admin_userSelect;

const toPlatformUser = (user: Prisma.admin_userGetPayload<{ select: typeof USER_FIELDS }>): PlatformUser => ({
  id: user.id,
  email: user.email,
  name: user.name,
  roleId: user.role.id,
  roleName: user.role.name,
  isSuperAdmin: user.role.isLocked,
});

/** The one check of a staff token, for requests and sockets: the token, its session and the account. */
export async function loadPlatformSession(token: string) {
  if (!token) throw new UnauthorizedError("Authentication required");
  const claims = verifyBearer(token);

  const session = await prisma.admin_login_history.findUnique({
    where: { tokenId: claims.jti },
    select: { id: true, logoutTime: true, lastActiveAt: true, adminUser: { select: USER_FIELDS } },
  });

  const user = session?.adminUser;
  if (!session || session.logoutTime || !user || user.id !== claims.sub || user.isDeleted) {
    throw new UnauthorizedError("Your session has ended. Please sign in again.", "SESSION_ENDED");
  }
  if (user.status !== "ACTIVE") throw new ForbiddenError("This account is inactive.", "ACCOUNT_INACTIVE");

  return {
    user: toPlatformUser(user),
    sessionId: session.id,
    lastActiveAt: session.lastActiveAt,
    jti: claims.jti,
    expiresAt: claims.exp * 1000,
  };
}

/** Which of these sessions would still pass the check above, by jti. For open sockets. */
export async function listLiveSessions(jtis: string[]): Promise<Map<string, PlatformUser>> {
  const rows = await prisma.admin_login_history.findMany({
    where: { tokenId: { in: jtis }, logoutTime: null, adminUser: { isDeleted: false, status: "ACTIVE" } },
    select: { tokenId: true, adminUser: { select: USER_FIELDS } },
  });
  return new Map(rows.map((row) => [row.tokenId, toPlatformUser(row.adminUser)]));
}

/**
 * Authentication for Qwiksoo staff on /superAdmin/*, against admin_user / admin_login_history.
 * `npm run check:route-guards` fails the build if a route under src/routes/api-webapp/superAdmin/
 * is not behind this middleware or explicitly allow-listed.
 */
export const platformAuthMiddleware: RequestHandler = async (req, _res, next) => {
  if (req.platformUser) {
    next();
    return;
  }

  const header = req.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const { user, jti, sessionId, lastActiveAt } = await loadPlatformSession(token);

  req.platformUser = user;
  req.platformSessionJti = jti;
  if (Date.now() - lastActiveAt.getTime() > LAST_ACTIVE_WRITE_MS) touchLastActive(sessionId, user.id);
  next();
};

// Fire and forget: a missed lastActiveAt write must never fail the request.
function touchLastActive(sessionId: string, adminUserId: string): void {
  const now = new Date();
  prisma
    .$transaction([
      prisma.admin_login_history.update({ where: { id: sessionId }, data: { lastActiveAt: now }, select: { id: true } }),
      prisma.admin_user.update({ where: { id: adminUserId }, data: { lastActiveAt: now }, select: { id: true } }),
    ])
    .catch((error: unknown) => logger.warn("[admin-auth] lastActiveAt not saved", { adminUserId, error }));
}

/** Every active permission for the locked "Super admin" role, else the role's own. Cached in Redis. */
export function listAdminPermissions(user: PlatformUser): Promise<string[]> {
  return redisService.getOrSet(permissionsKey(user.id), PERMISSION_CACHE_SECONDS, async () => {
    const rows = await prisma.admin_permission.findMany({
      where: {
        isActive: true,
        ...(user.isSuperAdmin ? {} : { roles: { some: { roleId: user.roleId, role: { isDeleted: false } } } }),
      },
      select: { name: true },
      orderBy: { name: "asc" },
    });
    return rows.map((row) => row.name);
  });
}

/** Call after a role, its permissions or a person's role changes. No id = everyone. Open sockets follow. */
export async function forgetAdminPermissions(adminUserId?: string): Promise<void> {
  if (adminUserId) await redisService.del(permissionsKey(adminUserId));
  else await redisService.deleteByPrefix("admin-permissions:");
  recheckStaffSockets(adminUserId);
}

/**
 * Permission guards for /superAdmin routes. Must come after platformAuthMiddleware. Names are
 * string literals from src/db/seed-data/admin-permissions.json (check:permission-names).
 */
export function requireAdminPermission(permission: string): RequestHandler {
  return requireAnyAdminPermission([permission]);
}

export function requireAnyAdminPermission(permissions: string[]): RequestHandler {
  if (permissions.length === 0) throw new Error("requireAnyAdminPermission needs at least one permission name");
  return async (req, _res, next) => {
    const held = new Set(await listAdminPermissions(currentPlatformUser(req)));
    if (!permissions.some((name) => held.has(name))) {
      throw new ForbiddenError("You do not have permission to do this.", "PERMISSION_DENIED");
    }
    next();
  };
}

// Super admin only, for routes no portal permission covers (the seeder).
// Must come after platformAuthMiddleware.
export const requireSuperAdmin: RequestHandler = (req, _res, next) => {
  if (!currentPlatformUser(req).isSuperAdmin) {
    throw new ForbiddenError("Your platform role does not allow this.", "PLATFORM_ROLE_DENIED");
  }
  next();
};
