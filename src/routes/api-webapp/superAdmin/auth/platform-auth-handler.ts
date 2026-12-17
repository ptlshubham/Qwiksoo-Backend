import crypto from "crypto";
import prisma from "../../../../config/dbPrisma";
import { env } from "../../../../config/env";
import { verifyPassword } from "../../../../services/auth/password.service";
import type { SessionMeta } from "../../../../services/auth/session.service";
import { signPlatformAccessToken } from "../../../../services/platform-auth/platform-token.service";
import { ForbiddenError, UnauthorizedError } from "../../../../utils/api-errors";
import type { LoginBody } from "../../../../validations/auth/session.validation";

/** Same rule as company sign-in: one message, same cost, whether or not the account exists. */
const INVALID_CREDENTIALS = "Invalid email or password";

export async function platformLogin(input: LoginBody, meta: SessionMeta) {
  const user = await prisma.platform_user.findFirst({
    where: { email: input.email, isDeleted: false },
    select: { id: true, passwordHash: true, isActive: true },
  });

  const passwordOk = await verifyPassword(input.password, user?.passwordHash);
  if (!user || !passwordOk) throw new UnauthorizedError(INVALID_CREDENTIALS, "INVALID_CREDENTIALS");
  if (!user.isActive) throw new ForbiddenError("This account is inactive.", "ACCOUNT_INACTIVE");

  const sessionJti = crypto.randomUUID();
  await prisma.platform_login_history.create({
    data: { platformUserId: user.id, tokenId: sessionJti, ipAddress: meta.ip, userAgent: meta.userAgent },
  });

  return { accessToken: signPlatformAccessToken(user.id, sessionJti), expiresIn: env.PLATFORM_ACCESS_TOKEN_TTL_SECONDS };
}

export async function platformLogout(sessionJti: string): Promise<void> {
  await prisma.platform_login_history.updateMany({
    where: { tokenId: sessionJti, logoutTime: null },
    data: { logoutTime: new Date() },
  });
}
