import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import { env } from "../../config/env";
import { ConflictError, UnauthorizedError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import { hashToken, newRefreshToken, refreshTokenExpiry, signAccessToken } from "./token.service";

/**
 * Company-user sessions: start, refresh (rotate), end.
 *
 * A session is one login_history row. Its `tokenId` is the `jti` of every access token issued
 * for it, so ending the session (logoutTime) kills every access token at once - authMiddleware
 * checks it on each request.
 */

export interface IssuedSession {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
}

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
}

/** Two tabs refreshing at the same moment both present the same token; the loser gets 409 and retries. */
const REFRESH_GRACE_MS = 15_000;

const SESSION_ENDED = "Your session has ended. Please sign in again.";
const sessionEnded = () => new UnauthorizedError(SESSION_ENDED, "SESSION_ENDED");
const refreshInProgress = () =>
  new ConflictError("This session was just refreshed. Retry the request.", "REFRESH_IN_PROGRESS");

export async function startSession(userId: string, meta: SessionMeta): Promise<IssuedSession> {
  const sessionJti = crypto.randomUUID();
  const refreshToken = newRefreshToken();

  await prisma.$transaction([
    prisma.login_history.create({
      data: { userId, tokenId: sessionJti, ipAddress: meta.ip, userAgent: meta.userAgent },
    }),
    prisma.refresh_token.create({
      data: { userId, sessionJti, tokenHash: hashToken(refreshToken), expiresAt: refreshTokenExpiry() },
    }),
  ]);

  return { accessToken: signAccessToken(userId, sessionJti), expiresIn: env.ACCESS_TOKEN_TTL_SECONDS, refreshToken };
}

/**
 * Exchanges a refresh token for a new access token and a new refresh token.
 *
 * Reuse detection: a token that was already rotated, presented again after the grace window,
 * means two parties hold it. The whole session is ended so neither copy keeps working.
 */
export async function rotateRefreshToken(rawToken: string | undefined): Promise<IssuedSession> {
  if (!rawToken) throw sessionEnded();

  const row = await prisma.refresh_token.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: {
      id: true,
      userId: true,
      sessionJti: true,
      expiresAt: true,
      rotatedAt: true,
      revokedAt: true,
      session: { select: { logoutTime: true } },
      user: {
        select: { isActive: true, isDeleted: true, company: { select: { isActive: true, isDeleted: true } } },
      },
    },
  });

  if (!row || row.revokedAt || row.session.logoutTime) throw sessionEnded();

  if (row.rotatedAt) {
    if (Date.now() - row.rotatedAt.getTime() <= REFRESH_GRACE_MS) throw refreshInProgress();
    await endSession(row.sessionJti);
    logger.warn("[auth] refresh token reuse detected - session ended", { userId: row.userId });
    throw sessionEnded();
  }

  if (row.expiresAt.getTime() <= Date.now()) throw sessionEnded();

  const { user } = row;
  if (!user.isActive || user.isDeleted || !user.company.isActive || user.company.isDeleted) {
    await endSession(row.sessionJti);
    throw sessionEnded();
  }

  const refreshToken = newRefreshToken();
  await prisma.$transaction(async (tx) => {
    // Conditional on rotatedAt still being null, so two racing requests cannot both rotate.
    const claimed = await tx.refresh_token.updateMany({
      where: { id: row.id, rotatedAt: null, revokedAt: null },
      data: { rotatedAt: new Date() },
    });
    if (claimed.count === 0) throw refreshInProgress();

    await tx.refresh_token.create({
      data: {
        userId: row.userId,
        sessionJti: row.sessionJti,
        tokenHash: hashToken(refreshToken),
        expiresAt: refreshTokenExpiry(),
      },
    });
  });

  return {
    accessToken: signAccessToken(row.userId, row.sessionJti),
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshToken,
  };
}

/** Ends one session: its access tokens stop working and its refresh tokens are revoked. */
export async function endSession(sessionJti: string, tx?: Prisma.TransactionClient): Promise<void> {
  if (!tx) {
    await prisma.$transaction((inner) => endSession(sessionJti, inner));
    return;
  }
  const now = new Date();
  await tx.login_history.updateMany({ where: { tokenId: sessionJti, logoutTime: null }, data: { logoutTime: now } });
  await tx.refresh_token.updateMany({ where: { sessionJti, revokedAt: null }, data: { revokedAt: now } });
}

/** Ends every session of a user - on removal, password change, or a security reset. */
export async function endAllSessionsForUser(userId: string, tx?: Prisma.TransactionClient): Promise<void> {
  if (!tx) {
    await prisma.$transaction((inner) => endAllSessionsForUser(userId, inner));
    return;
  }
  const now = new Date();
  await tx.login_history.updateMany({ where: { userId, logoutTime: null }, data: { logoutTime: now } });
  await tx.refresh_token.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
}
