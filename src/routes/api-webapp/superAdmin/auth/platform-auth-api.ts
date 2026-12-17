import { Router } from "express";
import { requireCaptcha } from "../../../../middleware/captcha.middleware";
import { platformAuthMiddleware } from "../../../../middleware/platform-auth.middleware";
import { loginLockoutLimiter, platformAuthLimiter } from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { currentPlatformSessionJti, currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { loginBodySchema, type LoginBody } from "../../../../validations/auth/session.validation";
import { platformLogin, platformLogout } from "./platform-auth-handler";

// Mounted at /superAdmin/auth. Only /login is public (allow-listed in check-route-guards.ts).
const router = Router();

router.post("/login", loginLockoutLimiter, platformAuthLimiter, requireCaptcha, validate({ body: loginBodySchema }), async (req, res) => {
  successResponse(res, "Signed in", await platformLogin(req.body as LoginBody, sessionMeta(req)));
});

router.post("/logout", platformAuthMiddleware, async (req, res) => {
  await platformLogout(currentPlatformSessionJti(req));
  successResponse(res, "Signed out");
});

router.get("/me", platformAuthMiddleware, async (req, res) => {
  successResponse(res, "Current platform user", currentPlatformUser(req));
});

export default router;
