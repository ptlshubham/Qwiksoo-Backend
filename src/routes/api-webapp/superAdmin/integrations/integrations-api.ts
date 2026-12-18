import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { testEmailLimiter } from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { PROVIDER_CODES } from "../../../../services/integrations/integration.service";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { emailSchema, idParamSchema } from "../../../../validations/common.validation";
import {
  cloneIntegration,
  createIntegration,
  deleteIntegration,
  listIntegrations,
  revealSecret,
  sendTestEmail,
  setIntegrationActive,
  updateIntegration,
  verifyIntegration,
  type CreateInput,
  type SaveInput,
} from "./integrations-handler";

// Mounted at /superAdmin/integrations. Providers, fields and checks: services/integrations/integration.service.ts.
const router = Router();

router.use(platformAuthMiddleware);

const nameSchema = z.string().trim().max(80).optional();
const secretParam = idParamSchema.extend({ key: z.string().min(1).max(60) });
const saveBody = z.object({
  name: nameSchema,
  values: z.record(z.string().max(60), z.string().trim().max(500)).default({}),
  // A Firebase service account key is a few KB of JSON.
  secrets: z.record(z.string().max(60), z.string().trim().max(20_000)).default({}),
  mode: z.enum(["test", "live"]).optional(),
});
const createBody = saveBody.extend({ provider: z.enum(PROVIDER_CODES, "Unknown provider"), isActive: z.boolean().optional() });
const cloneBody = z.object({ name: nameSchema });
const activeBody = z.object({ isActive: z.boolean() });
const testEmailBody = z.object({ to: emailSchema });

type IdParam = z.infer<typeof idParamSchema>;
type SecretParam = z.infer<typeof secretParam>;

const VIEW = requireAdminPermission("system.integrations.view");
const EDIT = requireAdminPermission("system.integrations.create_update");

router.get("/", VIEW, async (_req, res) => {
  successResponse(res, "Integrations", await listIntegrations());
});

router.post("/", EDIT, validate({ body: createBody }), async (req, res) => {
  successResponse(res, "Integration added", await createIntegration(req.body as CreateInput, currentPlatformUser(req), sessionMeta(req)), 201);
});

router.put("/:id", EDIT, validate({ params: idParamSchema, body: saveBody }), async (req, res) => {
  const { id } = req.params as IdParam;
  successResponse(res, "Integration saved", await updateIntegration(id, req.body as SaveInput, currentPlatformUser(req), sessionMeta(req)));
});

router.post("/:id/clone", EDIT, validate({ params: idParamSchema, body: cloneBody }), async (req, res) => {
  const { id } = req.params as IdParam;
  const { name } = req.body as z.infer<typeof cloneBody>;
  successResponse(res, "Integration cloned", await cloneIntegration(id, name, currentPlatformUser(req), sessionMeta(req)), 201);
});

router.patch("/:id/active", EDIT, validate({ params: idParamSchema, body: activeBody }), async (req, res) => {
  const { id } = req.params as IdParam;
  const { isActive } = req.body as z.infer<typeof activeBody>;
  successResponse(res, isActive ? "Integration switched on" : "Integration switched off", await setIntegrationActive(id, isActive, currentPlatformUser(req), sessionMeta(req)));
});

router.post("/:id/verify", VIEW, validate({ params: idParamSchema }), async (req, res) => {
  const { id } = req.params as IdParam;
  successResponse(res, "Integration checked", await verifyIntegration(id, currentPlatformUser(req), sessionMeta(req)));
});

// Reading a secret is a change-level permission: it can be copied out of the console.
router.get("/:id/secrets/:key", EDIT, validate({ params: secretParam }), async (req, res) => {
  const { id, key } = req.params as SecretParam;
  successResponse(res, "Secret", { value: await revealSecret(id, key, currentPlatformUser(req), sessionMeta(req)) });
});

router.delete("/:id", EDIT, validate({ params: idParamSchema }), async (req, res) => {
  const { id } = req.params as IdParam;
  await deleteIntegration(id, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Integration deleted", { id });
});

router.post("/:id/test-email", EDIT, testEmailLimiter, validate({ params: idParamSchema, body: testEmailBody }), async (req, res) => {
  const { id } = req.params as IdParam;
  const { to } = req.body as z.infer<typeof testEmailBody>;
  await sendTestEmail(id, to, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Test email sent", { to });
});

export default router;
