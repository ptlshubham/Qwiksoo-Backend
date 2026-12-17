import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import prisma from "../config/dbPrisma";
import { verifyAccessToken, type AccessTokenClaims } from "../services/auth/token.service";
import { ForbiddenError, UnauthorizedError } from "../utils/api-errors";

function verifyBearer(token: string): AccessTokenClaims {
  try {
    return verifyAccessToken(token);
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) throw new UnauthorizedError("Token expired or invalid");
    throw error;
  }
}

/**
 * Authentication for company users. The only one - there is deliberately no "optional auth"
 * middleware in this project (SECURITY_RULES.md §2).
 *
 * On every request it:
 *   1. verifies the Bearer JWT (signature, algorithm, issuer, audience, expiry),
 *   2. loads the session by the token's `jti` and rejects it if logged out,
 *   3. loads the user and company from the database and rejects inactive/deleted ones,
 *   4. sets req.user (no password hash) and req.sessionJti.
 *
 * req.user is the database row, never token claims, so a role change, deactivation or
 * logout takes effect on the next request.
 *
 * Statuses: 401 = no/invalid token or session ended (the portal signs in again);
 * 403 = valid session, account or company inactive.
 */
export const authMiddleware: RequestHandler = async (req, _res, next) => {
  // Already authenticated on this request (guard at mount level and on the route).
  if (req.user) {
    next();
    return;
  }

  const header = req.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new UnauthorizedError("Authentication required");

  const claims = verifyBearer(token);

  const session = await prisma.login_history.findUnique({
    where: { tokenId: claims.jti },
    select: {
      logoutTime: true,
      user: {
        select: {
          id: true,
          companyId: true,
          roleId: true,
          email: true,
          firstName: true,
          lastName: true,
          isActive: true,
          isDeleted: true,
          company: { select: { isActive: true, isDeleted: true } },
        },
      },
    },
  });

  const user = session?.user;
  if (!session || session.logoutTime || !user || user.id !== claims.sub || user.isDeleted) {
    throw new UnauthorizedError("Your session has ended. Please sign in again.", "SESSION_ENDED");
  }
  if (!user.isActive || !user.company.isActive || user.company.isDeleted) {
    throw new ForbiddenError("This account is inactive. Contact your administrator.", "ACCOUNT_INACTIVE");
  }

  req.user = {
    id: user.id,
    companyId: user.companyId,
    roleId: user.roleId,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
  };
  req.sessionJti = claims.jti;
  next();
};
