import { Router } from "express";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { healthCheckLimiter } from "../../../../middleware/rate-limit.middleware";
import { successResponse } from "../../../../utils/responseHandler";
import { getHealthReport, runChecksNow } from "./health-handler";

// Mounted at /superAdmin/health. The checks themselves are in services/health/health-check.service.ts.
const router = Router();

router.use(platformAuthMiddleware);

router.get("/", requireAdminPermission("system.health.view"), async (_req, res) => {
  successResponse(res, "API health", await getHealthReport());
});

router.post("/run", requireAdminPermission("system.health.view"), healthCheckLimiter, async (_req, res) => {
  successResponse(res, "Checks finished", await runChecksNow());
});

export default router;
