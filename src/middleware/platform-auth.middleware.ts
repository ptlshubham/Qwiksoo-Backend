import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import type { platform_role } from "@prisma/client";
import prisma from "../config/dbPrisma";
import {
  verifyPlatformAccessToken,
  type PlatformTokenClaims,
} from "../services/platform-auth/platform-token.service";
import { ForbiddenError, UnauthorizedError } from "../utils/api-errors";
import { currentPlatformUser } from "../utils/request-context";

function verifyBearer(token: string): PlatformTokenClaims {
  try {
    return verifyPlatformAccessToken(token);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) throw new UnauthorizedError("Token expired or invalid");
    throw error;
  }
}

/**
 * Authentication for Qwiksoo staff on /superAdmin/*. Mirrors authMiddleware, against the
 * separate platform_user / platform_login_history tables and the separate secret.
 *
 * A company user's token - even a company owner's - fails here: different secret, different
 * audience. `npm run check:route-guards` fails the build if a route under
 * src/routes/api-webapp/superAdmin/ is not behind this middleware or explicitly allow-listed.
 */
export const platformAuthMiddleware: RequestHandler = async (req, _res, next) => {
  if (req.platformUser) {
    next();
    return;
  }

  const header = req.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new UnauthorizedError("Authentication required");

  const claims = verifyBearer(token);

  const session = await prisma.platform_login_history.findUnique({
    where: { tokenId: claims.jti },
    select: {
      logoutTime: true,
      platformUser: {
        select: { id: true, email: true, name: true, role: true, isActive: true, isDeleted: true },
      },
    },
  });

  const user = session?.platformUser;
  if (!session || session.logoutTime || !user || user.id !== claims.sub || user.isDeleted) {
    throw new UnauthorizedError("Your session has ended. Please sign in again.", "SESSION_ENDED");
  }
  if (!user.isActive) throw new ForbiddenError("This account is inactive.", "ACCOUNT_INACTIVE");

  req.platformUser = { id: user.id, email: user.email, name: user.name, role: user.role };
  req.platformSessionJti = claims.jti;
  next();
};

/**
 * Limits a platform route to the given staff roles. Must come after platformAuthMiddleware.
 * Never grant platform capability from a company role - see SECURITY_RULES.md §4.
 */
export const requirePlatformRole =
  (...roles: platform_role[]): RequestHandler =>
  (req, _res, next) => {
    const user = currentPlatformUser(req);
    if (!roles.includes(user.role)) {
      throw new ForbiddenError("Your platform role does not allow this.", "PLATFORM_ROLE_DENIED");
    }
    next();
  };
