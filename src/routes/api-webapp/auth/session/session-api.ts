import { Router } from "express";
import { authMiddleware } from "../../../../middleware/auth.middleware";
import { requireCaptcha } from "../../../../middleware/captcha.middleware";
import { authLimiter, loginLockoutLimiter, refreshLimiter } from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import {
  clearRefreshCookie,
  REFRESH_COOKIE_NAME,
  setRefreshCookie,
} from "../../../../services/auth/token.service";
import { currentSessionJti, currentUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { loginBodySchema, type LoginBody } from "../../../../validations/auth/session.validation";
import { getMe, login, logout, refresh } from "./session-handler";

// Mounted at /auth. /login and /refresh-token are public on purpose and are listed, with
// reasons, in scripts/check-route-guards.ts. Every other route here takes authMiddleware.
const router = Router();

// Public: issues the session. Lockout (per email) + rate limit (per IP) + captcha.
router.post("/login", loginLockoutLimiter, authLimiter, requireCaptcha, validate({ body: loginBodySchema }), async (req, res) => {
  const session = await login(req.body as LoginBody, sessionMeta(req));
  setRefreshCookie(res, session.refreshToken);
  successResponse(res, "Signed in", { accessToken: session.accessToken, expiresIn: session.expiresIn });
});

// Public: authenticates on the httpOnly refresh cookie alone. validateRequestOrigin in app.ts
// is its CSRF defence. 409 REFRESH_IN_PROGRESS means another tab just refreshed: retry once.
router.post("/refresh-token", refreshLimiter, async (req, res) => {
  const session = await refresh(req.cookies?.[REFRESH_COOKIE_NAME]);
  setRefreshCookie(res, session.refreshToken);
  successResponse(res, "Session refreshed", { accessToken: session.accessToken, expiresIn: session.expiresIn });
});

router.post("/logout", authMiddleware, async (req, res) => {
  await logout(currentSessionJti(req));
  clearRefreshCookie(res);
  successResponse(res, "Signed out");
});

router.get("/me", authMiddleware, async (req, res) => {
  successResponse(res, "Current user", await getMe(currentUser(req)));
});

export default router;
