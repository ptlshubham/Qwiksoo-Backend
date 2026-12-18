import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { testEmailLimiter } from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { TEMPLATE_NAMES } from "../../../../services/mail/email-template.service";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { emailSchema } from "../../../../validations/common.validation";
import {
  deleteEmailTemplate,
  getEmailTemplate,
  listEmailTemplates,
  previewEmailTemplate,
  saveEmailTemplate,
  sendTestEmailTemplate,
  setEmailTemplateStatus,
  type SaveInput,
} from "./email-templates-handler";

// Mounted at /superAdmin/email-templates. Which emails exist: services/mail/email-template.service.ts.
const router = Router();

router.use(platformAuthMiddleware);

const nameParam = z.object({ name: z.enum(TEMPLATE_NAMES, "Unknown email template") });
const contentBody = z.object({
  subject: z.string().trim().min(1, "Enter a subject line.").max(200),
  preheader: z.string().trim().max(200).default(""),
  body: z.string().trim().min(1, "The email can't be empty.").max(100_000),
  useLayout: z.boolean().default(true),
});
const statusSchema = z.enum(["active", "draft"]);
const saveBody = contentBody.extend({ status: statusSchema });
const statusBody = z.object({ status: statusSchema });
const testBody = contentBody.extend({ to: emailSchema });

type NameParam = z.infer<typeof nameParam>;
type Content = z.infer<typeof contentBody>;

const VIEW = requireAdminPermission("content.email_templates.view");
const EDIT = requireAdminPermission("content.email_templates.create_update");

router.get("/", VIEW, async (_req, res) => {
  successResponse(res, "Email templates", await listEmailTemplates());
});

router.get("/:name", VIEW, validate({ params: nameParam }), async (req, res) => {
  const { name } = req.params as NameParam;
  successResponse(res, "Email template", await getEmailTemplate(name));
});

router.put("/:name", EDIT, validate({ params: nameParam, body: saveBody }), async (req, res) => {
  const { name } = req.params as NameParam;
  successResponse(res, "Email template saved", await saveEmailTemplate(name, req.body as SaveInput, currentPlatformUser(req), sessionMeta(req)));
});

router.patch("/:name/status", EDIT, validate({ params: nameParam, body: statusBody }), async (req, res) => {
  const { name } = req.params as NameParam;
  const { status } = req.body as z.infer<typeof statusBody>;
  successResponse(res, status === "active" ? "Email turned on" : "Email turned off", await setEmailTemplateStatus(name, status, currentPlatformUser(req), sessionMeta(req)));
});

router.post("/:name/preview", VIEW, validate({ params: nameParam, body: contentBody }), async (req, res) => {
  const { name } = req.params as NameParam;
  successResponse(res, "Preview", previewEmailTemplate(name, req.body as Content));
});

router.post("/:name/test", EDIT, testEmailLimiter, validate({ params: nameParam, body: testBody }), async (req, res) => {
  const { name } = req.params as NameParam;
  const { to, ...content } = req.body as z.infer<typeof testBody>;
  await sendTestEmailTemplate(name, content, to, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Test email sent", { to });
});

router.delete("/:name", EDIT, validate({ params: nameParam }), async (req, res) => {
  const { name } = req.params as NameParam;
  successResponse(res, "Email template deleted", await deleteEmailTemplate(name, currentPlatformUser(req), sessionMeta(req)));
});

export default router;
