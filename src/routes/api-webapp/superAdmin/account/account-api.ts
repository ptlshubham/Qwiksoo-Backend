import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware } from "../../../../middleware/platform-auth.middleware";
import { authLimiter, uploadLimiter } from "../../../../middleware/rate-limit.middleware";
import { singleFile } from "../../../../middleware/upload.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { AVATAR_MAX_BYTES } from "../../../../services/storage/avatar.service";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { paginationQuerySchema } from "../../../../validations/common.validation";
import {
  deleteAvatar,
  disableTwoFactor,
  enableTwoFactor,
  getAccount,
  listActivity,
  listLoginHistory,
  startTwoFactorSetup,
  updateNotifications,
  updateProfile,
  uploadAvatar,
  type NotificationsInput,
  type PageQuery,
  type ProfileInput,
} from "./account-handler";

// Mounted at /superAdmin/account. Every route acts on the signed-in person only, so no permission is needed.
const router = Router();

router.use(platformAuthMiddleware);

const codeSchema = z.string().regex(/^\d{6}$/, "Enter the 6-digit code");

const profileBody = z.object({
  name: z.string().trim().min(1, "Enter your full name").max(150),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[\d\s-]{10,16}$/, "Enter a 10-digit phone number, for example +91 98450 12345")
    .or(z.literal(""))
    .nullable()
    .transform((value) => value || null),
  jobTitle: z.string().trim().max(80, "Use 80 characters or fewer").nullable().transform((value) => value || null),
});
const notificationsBody = z
  .object({ assigned: z.boolean().optional(), digest: z.boolean().optional(), urgent: z.boolean().optional() })
  .refine((body) => Object.values(body).some((value) => value !== undefined), "Send at least one setting");
const enableBody = z.object({ code: codeSchema });
const disableBody = z.object({ password: z.string().min(1, "Enter your password").max(200), code: codeSchema });

type EnableBody = z.infer<typeof enableBody>;
type DisableBody = z.infer<typeof disableBody>;

router.get("/", async (req, res) => {
  successResponse(res, "Account", await getAccount(currentPlatformUser(req).id));
});

router.patch("/profile", validate({ body: profileBody }), async (req, res) => {
  successResponse(res, "Profile saved", await updateProfile(currentPlatformUser(req), req.body as ProfileInput, sessionMeta(req)));
});

router.patch("/notifications", validate({ body: notificationsBody }), async (req, res) => {
  successResponse(res, "Notifications saved", await updateNotifications(currentPlatformUser(req).id, req.body as NotificationsInput));
});

router.put("/avatar", uploadLimiter, singleFile("photo", AVATAR_MAX_BYTES), async (req, res) => {
  successResponse(res, "Photo saved", { avatarUrl: await uploadAvatar(currentPlatformUser(req), req.file?.buffer, sessionMeta(req)) });
});

router.delete("/avatar", async (req, res) => {
  await deleteAvatar(currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Photo removed", { avatarUrl: null });
});

// Two-step routes check a code or the password, so they share the credential rate limit.
router.post("/two-factor/setup", authLimiter, async (req, res) => {
  successResponse(res, "Scan the code with your authenticator app", await startTwoFactorSetup(currentPlatformUser(req)));
});

router.post("/two-factor/enable", authLimiter, validate({ body: enableBody }), async (req, res) => {
  const { code } = req.body as EnableBody;
  successResponse(res, "Two-step verification is on", await enableTwoFactor(currentPlatformUser(req), code, sessionMeta(req)));
});

router.post("/two-factor/disable", authLimiter, validate({ body: disableBody }), async (req, res) => {
  const { password, code } = req.body as DisableBody;
  successResponse(res, "Two-step verification is off", await disableTwoFactor(currentPlatformUser(req), password, code, sessionMeta(req)));
});

router.get("/login-history", validate({ query: paginationQuerySchema }), async (req, res) => {
  successResponse(res, "Login history", await listLoginHistory(currentPlatformUser(req).id, req.query as unknown as PageQuery));
});

router.get("/activity", validate({ query: paginationQuerySchema }), async (req, res) => {
  successResponse(res, "Activity", await listActivity(currentPlatformUser(req).id, req.query as unknown as PageQuery));
});

export default router;
