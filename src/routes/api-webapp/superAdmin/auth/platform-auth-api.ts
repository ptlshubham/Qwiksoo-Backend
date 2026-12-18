import { Router } from "express";
import { z } from "zod";
import { requireCaptcha } from "../../../../middleware/captcha.middleware";
import { listAdminPermissions, platformAuthMiddleware } from "../../../../middleware/platform-auth.middleware";
import {
  authLimiter,
  loginLockoutLimiter,
  otpVerifyLimiter,
  platformAuthLimiter,
  refreshLimiter,
} from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { hashPassword, verifyPassword } from "../../../../services/auth/password.service";
import { hashToken } from "../../../../services/auth/token.service";
import { checkTotp } from "../../../../services/auth/two-factor.service";
import { endAdminSessions, listAdminSessions, writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import {
  ADMIN_REFRESH_COOKIE_NAME,
  clearAdminRefreshCookie,
  setAdminRefreshCookie,
} from "../../../../services/platform-auth/platform-token.service";
import { ApiError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "../../../../utils/api-errors";
import { logger } from "../../../../utils/logger";
import { currentPlatformSessionJti, currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { loginBodySchema, type LoginBody } from "../../../../validations/auth/session.validation";
import { emailSchema, idParamSchema, newPasswordSchema, type IdParam } from "../../../../validations/common.validation";
import {
  BAD_INVITE,
  CHALLENGE_EXPIRED,
  INVALID_CREDENTIALS,
  INVITE_PENDING,
  REFRESH_GRACE_MS,
  RESET_EXPIRED,
  RESET_TOKEN_SECONDS,
  TWO_FACTOR_CHALLENGE_SECONDS,
  WRONG_CODE,
  activateInvitedAdmin,
  assertNotBlocked,
  blockSubjects,
  challengeUser,
  consumeResetToken,
  emailSubject,
  endTwoFactorChallenge,
  findAdminForLogin,
  findAdminRefreshToken,
  getAdminPasswordHash,
  getAdminProfile,
  inviteTokenUser,
  issueResetToken,
  issueTwoFactorChallenge,
  recordAttempt,
  resetCodeMatches,
  requestPasswordReset,
  rotateAdminRefreshToken,
  setAdminPassword,
  startAdminSession,
  type BlockSubject,
} from "./platform-auth-handler";

// Mounted at /superAdmin/auth. Public routes are listed with reasons in scripts/check-route-guards.ts.
const router = Router();

const forgotPasswordBody = z.object({ email: emailSchema });
const verifyResetCodeBody = z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code") });
const resetPasswordBody = z.object({ resetToken: z.string().min(1, "Required").max(200), password: newPasswordSchema });
const acceptInviteBody = z.object({
  token: z.string().min(1, "Required").max(200),
  name: z.string().trim().min(1, "Required").max(150).optional(),
  password: newPasswordSchema,
});
const twoFactorLoginBody = z.object({ challengeToken: z.string().min(1, "Required").max(200), code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code") });
const changePasswordBody = z.object({ currentPassword: z.string().min(1, "Required").max(200), newPassword: newPasswordSchema });

type ForgotPasswordBody = z.infer<typeof forgotPasswordBody>;
type VerifyResetCodeBody = z.infer<typeof verifyResetCodeBody>;
type ResetPasswordBody = z.infer<typeof resetPasswordBody>;
type AcceptInviteBody = z.infer<typeof acceptInviteBody>;
type ChangePasswordBody = z.infer<typeof changePasswordBody>;
type TwoFactorLoginBody = z.infer<typeof twoFactorLoginBody>;

const sessionEnded = () => new UnauthorizedError("Your session has ended. Please sign in again.", "SESSION_ENDED");
const refreshInProgress = () => new ConflictError("This session was just refreshed. Retry the request.", "REFRESH_IN_PROGRESS");

// ---------------------------------------------------------------- sign-in and session

router.post("/login", loginLockoutLimiter, platformAuthLimiter, requireCaptcha, validate({ body: loginBodySchema }), async (req, res) => {
  const { email, password } = req.body as LoginBody;
  const meta = sessionMeta(req);
  const user = await findAdminForLogin(email);
  await assertNotBlocked(blockSubjects(email, meta.ip, user?.id));

  const attempt = { type: "PASSWORD", subject: emailSubject(email), adminUserId: user?.id ?? null, email, meta } as const;
  // An invited person has no password until they use the invite link: tell them, not "wrong password".
  if (user?.status === "INVITED") {
    await recordAttempt({ ...attempt, success: false, failureReason: "INVITE_PENDING" });
    throw new ForbiddenError(INVITE_PENDING, "INVITE_PENDING");
  }
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    await recordAttempt({ ...attempt, success: false, failureReason: "INVALID_CREDENTIALS" });
    throw new UnauthorizedError(INVALID_CREDENTIALS, "INVALID_CREDENTIALS");
  }
  if (user.status !== "ACTIVE") {
    await recordAttempt({ ...attempt, success: false, failureReason: "ACCOUNT_INACTIVE" });
    throw new ForbiddenError("This account is inactive.", "ACCOUNT_INACTIVE");
  }
  await recordAttempt({ ...attempt, success: true });

  // Two-step on: no session yet, only a challenge to finish with the authenticator code.
  if (user.twoFactorEnabled) {
    const challengeToken = await issueTwoFactorChallenge(user.id);
    successResponse(res, "Enter the code from your authenticator app", { twoFactorRequired: true, challengeToken, expiresIn: TWO_FACTOR_CHALLENGE_SECONDS });
    return;
  }

  const { refreshToken, ...session } = await startAdminSession(user.id, meta, "Signed in");
  setAdminRefreshCookie(res, refreshToken);
  successResponse(res, "Signed in", session);
});

router.post("/login/two-factor", otpVerifyLimiter, platformAuthLimiter, validate({ body: twoFactorLoginBody }), async (req, res) => {
  const { challengeToken, code } = req.body as TwoFactorLoginBody;
  const meta = sessionMeta(req);
  const user = await challengeUser(challengeToken);
  if (!user || user.status !== "ACTIVE" || !user.twoFactorEnabled) throw new ApiError(400, CHALLENGE_EXPIRED, "CHALLENGE_EXPIRED");
  await assertNotBlocked(blockSubjects(user.email, meta.ip, user.id));

  const ok = await checkTotp(user.id, user.secret, code);
  await recordAttempt({
    type: "TWO_FACTOR",
    subject: emailSubject(user.email),
    success: ok,
    adminUserId: user.id,
    email: user.email,
    failureReason: ok ? undefined : "WRONG_CODE",
    meta,
  });
  if (!ok) throw new ValidationError(WRONG_CODE, "code");

  await endTwoFactorChallenge(user.id);
  const { refreshToken, ...session } = await startAdminSession(user.id, meta, "Signed in");
  setAdminRefreshCookie(res, refreshToken);
  successResponse(res, "Signed in", session);
});

// Authenticates on the httpOnly refresh cookie alone; validateRequestOrigin is its CSRF defence.
router.post("/refresh-token", refreshLimiter, async (req, res) => {
  const raw: unknown = req.cookies?.[ADMIN_REFRESH_COOKIE_NAME];
  if (typeof raw !== "string" || !raw) throw sessionEnded();

  const row = await findAdminRefreshToken(hashToken(raw));
  if (!row || row.revokedAt || row.session.logoutTime) throw sessionEnded();
  if (row.rotatedAt) {
    if (Date.now() - row.rotatedAt.getTime() <= REFRESH_GRACE_MS) throw refreshInProgress();
    // A rotated token presented again means two parties hold it: end the session for both.
    await endAdminSessions({ sessionJti: row.sessionJti }, "REUSE_DETECTED");
    logger.warn("[admin-auth] refresh token reuse detected - session ended", { adminUserId: row.adminUserId });
    throw sessionEnded();
  }
  if (row.expiresAt.getTime() <= Date.now()) throw sessionEnded();
  if (row.adminUser.status !== "ACTIVE" || row.adminUser.isDeleted) {
    await endAdminSessions({ sessionJti: row.sessionJti }, "REVOKED");
    throw sessionEnded();
  }

  const rotated = await rotateAdminRefreshToken(row);
  if (!rotated) throw refreshInProgress();
  const { refreshToken, ...session } = rotated;
  setAdminRefreshCookie(res, refreshToken);
  successResponse(res, "Session refreshed", session);
});

router.post("/logout", platformAuthMiddleware, async (req, res) => {
  await endAdminSessions({ sessionJti: currentPlatformSessionJti(req) }, "LOGOUT");
  await writeAuditLog({ actor: currentPlatformUser(req), category: "SIGN_IN", action: "Signed out", meta: sessionMeta(req) });
  clearAdminRefreshCookie(res);
  successResponse(res, "Signed out");
});

router.get("/me", platformAuthMiddleware, async (req, res) => {
  const user = currentPlatformUser(req);
  const [profile, permissions] = await Promise.all([getAdminProfile(user.id), listAdminPermissions(user)]);
  successResponse(res, "Current platform user", {
    ...profile,
    role: { id: user.roleId, name: user.roleName, isLocked: user.isSuperAdmin },
    permissions,
  });
});

router.get("/sessions", platformAuthMiddleware, async (req, res) => {
  const currentJti = currentPlatformSessionJti(req);
  const { items } = await listAdminSessions({ adminUserId: currentPlatformUser(req).id, page: 1, pageSize: 100 });
  successResponse(
    res,
    "My sessions",
    items.map(({ tokenId, adminUser: _adminUser, ...session }) => ({ ...session, current: tokenId === currentJti }))
  );
});

router.delete("/sessions", platformAuthMiddleware, async (req, res) => {
  const ended = await endAdminSessions({ adminUserId: currentPlatformUser(req).id, exceptSessionJti: currentPlatformSessionJti(req) }, "REVOKED");
  successResponse(res, "Other sessions ended", { ended });
});

router.delete("/sessions/:id", platformAuthMiddleware, validate({ params: idParamSchema }), async (req, res) => {
  const { id } = req.params as IdParam;
  const ended = await endAdminSessions({ id, adminUserId: currentPlatformUser(req).id }, "REVOKED");
  if (ended === 0) throw new NotFoundError("Session not found");
  successResponse(res, "Session ended");
});

router.post("/change-password", platformAuthMiddleware, authLimiter, validate({ body: changePasswordBody }), async (req, res) => {
  const user = currentPlatformUser(req);
  const { currentPassword, newPassword } = req.body as ChangePasswordBody;

  // 400, not 401: a 401 would make the portal sign the person out.
  if (!(await verifyPassword(currentPassword, await getAdminPasswordHash(user.id)))) {
    throw new ValidationError("Your current password is incorrect.", "currentPassword");
  }
  if (currentPassword === newPassword) throw new ValidationError("Use a password different from your current one.", "newPassword");

  await setAdminPassword(user.id, await hashPassword(newPassword), {
    keepSessionJti: currentPlatformSessionJti(req),
    action: "Changed their password",
    meta: sessionMeta(req),
  });
  successResponse(res, "Password changed. Your other sessions were signed out.");
});

// ---------------------------------------------------------------- forgot password (OTP in Redis)

router.post("/forgot-password", platformAuthLimiter, requireCaptcha, validate({ body: forgotPasswordBody }), async (req, res) => {
  await requestPasswordReset((req.body as ForgotPasswordBody).email);
  successResponse(res, "A code is on its way.");
});

router.post("/verify-reset-code", otpVerifyLimiter, platformAuthLimiter, validate({ body: verifyResetCodeBody }), async (req, res) => {
  const { email, code } = req.body as VerifyResetCodeBody;
  const meta = sessionMeta(req);
  const user = await findAdminForLogin(email);
  await assertNotBlocked(blockSubjects(email, meta.ip, user?.id));

  const ok = Boolean(user && (await resetCodeMatches(user.id, code)));
  await recordAttempt({
    type: "OTP_PASSWORD_RESET",
    subject: emailSubject(email),
    success: ok,
    adminUserId: user?.id ?? null,
    email,
    failureReason: ok ? undefined : "WRONG_CODE",
    meta,
  });
  if (!ok || !user) throw new ValidationError(WRONG_CODE, "code");

  successResponse(res, "Code verified", { resetToken: await issueResetToken(user.id), expiresIn: RESET_TOKEN_SECONDS });
});

router.post("/reset-password", platformAuthLimiter, validate({ body: resetPasswordBody }), async (req, res) => {
  const { resetToken, password } = req.body as ResetPasswordBody;
  const adminUserId = await consumeResetToken(resetToken);
  if (!adminUserId) throw new ValidationError(RESET_EXPIRED, "resetToken");

  const changed = await setAdminPassword(adminUserId, await hashPassword(password), {
    action: "Reset their password",
    meta: sessionMeta(req),
  });
  if (!changed) throw new ValidationError(RESET_EXPIRED, "resetToken");
  successResponse(res, "Password reset. Sign in with your new password.");
});

// ---------------------------------------------------------------- invites

router.post("/accept-invite", platformAuthLimiter, validate({ body: acceptInviteBody }), async (req, res) => {
  const { token, name, password } = req.body as AcceptInviteBody;
  const meta = sessionMeta(req);
  const ipSubject: BlockSubject = { type: "IP", value: meta.ip ?? "unknown" };
  await assertNotBlocked([ipSubject]);

  const adminUserId = await inviteTokenUser(token);
  await recordAttempt({
    type: "INVITE_ACCEPT",
    subject: ipSubject,
    success: adminUserId !== null,
    adminUserId,
    email: null,
    failureReason: adminUserId ? undefined : "BAD_INVITE",
    meta,
  });
  if (!adminUserId) throw new ValidationError(BAD_INVITE, "token");

  const user = await activateInvitedAdmin(adminUserId, { passwordHash: await hashPassword(password), name, meta });
  if (!user) throw new ValidationError(BAD_INVITE, "token");

  const { refreshToken, ...session } = await startAdminSession(user.id, meta, "Signed in after accepting the invite");
  setAdminRefreshCookie(res, refreshToken);
  successResponse(res, "Welcome to Qwiksoo", session);
});

export default router;
