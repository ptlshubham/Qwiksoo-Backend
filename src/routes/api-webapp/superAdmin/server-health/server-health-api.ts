import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { healthCheckLimiter } from "../../../../middleware/rate-limit.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { successResponse } from "../../../../utils/responseHandler";
import { paginationQuerySchema, searchTermSchema } from "../../../../validations/common.validation";
import { checkNow, getOverview, getServiceHistory, listEndpoints, type EndpointQuery } from "./server-health-handler";

// Mounted at /superAdmin/server-health. The checks are in services/health/server-health.service.ts.
const router = Router();

router.use(platformAuthMiddleware);

const historyParams = z.object({ key: z.string().min(1).max(80) });
const endpointQuery = paginationQuerySchema.extend({
  window: z.enum(["15m", "1h", "24h"]).default("1h"),
  sort: z.enum(["errors", "latency", "calls"]).default("errors"),
  search: searchTermSchema,
});

router.get("/overview", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Server health", await getOverview());
});

router.get("/endpoints", requireAdminPermission("system.monitoring.view"), validate({ query: endpointQuery }), async (req, res) => {
  successResponse(res, "API routes", await listEndpoints(req.query as unknown as EndpointQuery));
});

router.get("/history/:key", requireAdminPermission("system.monitoring.view"), validate({ params: historyParams }), async (req, res) => {
  successResponse(res, "Last 24 hours", await getServiceHistory(String(req.params.key)));
});

router.post("/check-now", requireAdminPermission("system.monitoring.view"), healthCheckLimiter, async (_req, res) => {
  successResponse(res, "Checks finished", await checkNow());
});

export default router;
