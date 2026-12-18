import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { listAdminSessions } from "../../../../services/platform-auth/admin-auth.service";
import { currentPlatformSessionJti, currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import {
  emailSchema,
  idParamSchema,
  paginationQuerySchema,
  searchTermSchema,
  type IdParam,
} from "../../../../validations/common.validation";
import {
  MAX_BLOCK_MINUTES,
  createManualBlock,
  endOtherSessions,
  endSessionById,
  getSecurityOverview,
  liftBlock,
  listAuditLog,
  listBlocks,
  listLoginAttempts,
  type AuditQuery,
  type BlockQuery,
  type LoginAttemptQuery,
} from "./security-handler";

// Mounted at /superAdmin/security: sessions, sign-in attempts, the block list and the audit log.
const router = Router();

router.use(platformAuthMiddleware);

const booleanQuery = z
  .enum(["true", "false"])
  .transform((value) => value === "true")
  .optional();
const dateRange = { from: z.coerce.date().optional(), to: z.coerce.date().optional() };

const sessionsQuery = paginationQuerySchema.extend({ adminUserId: z.uuid("Invalid id").optional() });
const attemptsQuery = paginationQuerySchema.extend({
  attemptType: z.enum(["PASSWORD", "OTP_PASSWORD_RESET", "TWO_FACTOR", "INVITE_ACCEPT"]).optional(),
  success: booleanQuery,
  search: searchTermSchema,
  ...dateRange,
});
const blocksQuery = paginationQuerySchema.extend({
  active: booleanQuery,
  subjectType: z.enum(["USER", "EMAIL", "IP"]).optional(),
});
const blockMinutes = z.number().int().min(1).max(MAX_BLOCK_MINUTES).nullable().default(null);
const blockBody = z.discriminatedUnion("subjectType", [
  z.object({ subjectType: z.literal("USER"), subjectValue: z.uuid("Invalid id"), minutes: blockMinutes }),
  z.object({ subjectType: z.literal("EMAIL"), subjectValue: emailSchema, minutes: blockMinutes }),
  z.object({ subjectType: z.literal("IP"), subjectValue: z.union([z.ipv4(), z.ipv6()], "Enter a valid IP address"), minutes: blockMinutes }),
]);
const auditQuery = paginationQuerySchema.extend({
  category: z.enum(["SIGN_IN", "SETTINGS", "USERS", "ACCESS", "EXPORT"]).optional(),
  actorId: z.uuid("Invalid id").optional(),
  failed: booleanQuery,
  search: searchTermSchema,
  ...dateRange,
});

type SessionsQuery = z.infer<typeof sessionsQuery>;
type BlockBody = z.infer<typeof blockBody>;

router.get("/overview", requireAdminPermission("system.security.view"), async (_req, res) => {
  successResponse(res, "Security overview", await getSecurityOverview());
});

// ---------------------------------------------------------------- sessions

router.get("/sessions", requireAdminPermission("system.security.view"), validate({ query: sessionsQuery }), async (req, res) => {
  const currentJti = currentPlatformSessionJti(req);
  const result = await listAdminSessions(req.query as unknown as SessionsQuery);
  successResponse(res, "Sessions", {
    ...result,
    items: result.items.map(({ tokenId, ...session }) => ({ ...session, current: tokenId === currentJti })),
  });
});

router.post("/sessions/end-others", requireAdminPermission("system.security.create_update"), async (req, res) => {
  const ended = await endOtherSessions(currentPlatformSessionJti(req), currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Other sessions ended", { ended });
});

router.delete("/sessions/:id", requireAdminPermission("system.security.create_update"), validate({ params: idParamSchema }), async (req, res) => {
  await endSessionById((req.params as IdParam).id, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Session ended");
});

// ---------------------------------------------------------------- attempts and blocks

router.get("/login-attempts", requireAdminPermission("system.security.view"), validate({ query: attemptsQuery }), async (req, res) => {
  successResponse(res, "Sign-in attempts", await listLoginAttempts(req.query as unknown as LoginAttemptQuery));
});

router.get("/block-list", requireAdminPermission("system.security.view"), validate({ query: blocksQuery }), async (req, res) => {
  successResponse(res, "Block list", await listBlocks(req.query as unknown as BlockQuery));
});

router.post("/block-list", requireAdminPermission("system.security.create_update"), validate({ body: blockBody }), async (req, res) => {
  const block = await createManualBlock(req.body as BlockBody, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Blocked", block, 201);
});

router.post(
  "/block-list/:id/unblock",
  requireAdminPermission("system.security.create_update"),
  validate({ params: idParamSchema }),
  async (req, res) => {
    await liftBlock((req.params as IdParam).id, currentPlatformUser(req), sessionMeta(req));
    successResponse(res, "Unblocked");
  }
);

// ---------------------------------------------------------------- audit log

router.get("/audit-log", requireAdminPermission("system.security.view"), validate({ query: auditQuery }), async (req, res) => {
  successResponse(res, "Audit log", await listAuditLog(req.query as unknown as AuditQuery));
});

export default router;
