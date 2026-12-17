import prisma from "../../../../config/dbPrisma";
import { verifyPassword } from "../../../../services/auth/password.service";
import {
  endSession,
  rotateRefreshToken,
  startSession,
  type IssuedSession,
  type SessionMeta,
} from "../../../../services/auth/session.service";
import { listGrantedPermissions } from "../../../../services/rbac/permission-check.service";
import type { AuthUser } from "../../../../types/auth.types";
import { ForbiddenError, UnauthorizedError } from "../../../../utils/api-errors";
import type { LoginBody } from "../../../../validations/auth/session.validation";

/**
 * One message for "no such email" and "wrong password", and the same bcrypt cost for both
 * (verifyPassword compares against a dummy hash), so sign-in never reveals whether an account
 * exists. "Inactive" is only said after the password was right.
 */
const INVALID_CREDENTIALS = "Invalid email or password";

export async function login(input: LoginBody, meta: SessionMeta): Promise<IssuedSession> {
  const user = await prisma.user.findFirst({
    where: { email: input.email, isDeleted: false },
    select: {
      id: true,
      passwordHash: true,
      isActive: true,
      company: { select: { isActive: true, isDeleted: true } },
    },
  });

  const passwordOk = await verifyPassword(input.password, user?.passwordHash);
  if (!user || !passwordOk) throw new UnauthorizedError(INVALID_CREDENTIALS, "INVALID_CREDENTIALS");

  if (!user.isActive || !user.company.isActive || user.company.isDeleted) {
    throw new ForbiddenError("This account is inactive. Contact your administrator.", "ACCOUNT_INACTIVE");
  }

  return startSession(user.id, meta);
}

export const refresh = (rawRefreshToken: string | undefined): Promise<IssuedSession> =>
  rotateRefreshToken(rawRefreshToken);

export const logout = (sessionJti: string): Promise<void> => endSession(sessionJti);

/** The signed-in user and every permission they hold - what the portal builds menus from. */
export async function getMe(user: AuthUser): Promise<{ user: AuthUser; permissions: string[] }> {
  return { user, permissions: await listGrantedPermissions(user) };
}
