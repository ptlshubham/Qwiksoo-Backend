import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { idParamSchema, paginationQuerySchema, searchTermSchema, type IdParam } from "../../../../validations/common.validation";
import { deleteErrorLog, getErrorLog, getErrorLogStats, listErrorLogs, resolveErrorLog, type ErrorLogQuery } from "./error-logs-handler";

// Mounted at /superAdmin/error-logs. The rows are written by services/error-log/error-store.service.ts.
const router = Router();

router.use(platformAuthMiddleware);

const listQuery = paginationQuerySchema.extend({
  severity: z.enum(["CRITICAL", "MAJOR", "MINOR"]).optional(),
  status: z.enum(["OPEN", "RESOLVED"]).optional(),
  source: z.enum(["API", "CRON", "WORKER", "STARTUP", "UNCAUGHT"]).optional(),
  search: searchTermSchema,
  sort: z.enum(["priority", "lastSeen", "count", "firstSeen"]).default("priority"),
});

router.get("/stats", requireAdminPermission("system.error_logs.view"), async (_req, res) => {
  successResponse(res, "Error log totals", await getErrorLogStats());
});

router.get("/", requireAdminPermission("system.error_logs.view"), validate({ query: listQuery }), async (req, res) => {
  successResponse(res, "Error logs", await listErrorLogs(req.query as unknown as ErrorLogQuery));
});

router.get("/:id", requireAdminPermission("system.error_logs.view"), validate({ params: idParamSchema }), async (req, res) => {
  successResponse(res, "Error log", await getErrorLog((req.params as IdParam).id));
});

router.post("/:id/resolve", requireAdminPermission("system.error_logs.create_update"), validate({ params: idParamSchema }), async (req, res) => {
  successResponse(res, "Error resolved", await resolveErrorLog((req.params as IdParam).id, currentPlatformUser(req), sessionMeta(req)));
});

router.delete("/:id", requireAdminPermission("system.error_logs.delete"), validate({ params: idParamSchema }), async (req, res) => {
  await deleteErrorLog((req.params as IdParam).id, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Error log deleted");
});

export default router;
