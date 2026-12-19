import { Router } from "express";
import platformAuthApi from "./auth/platform-auth-api";
import appVersionsApi from "./app-versions/app-versions-api";
import emailTemplatesApi from "./email-templates/email-templates-api";
import errorLogsApi from "./error-logs/error-logs-api";
import integrationsApi from "./integrations/integrations-api";
import healthApi from "./health/health-api";
import migrationsApi from "./migrations/migrations-api";
import monitoringApi from "./monitoring/monitoring-api";
import serverHealthApi from "./server-health/server-health-api";
import seedApi from "./seed/seed-api";
import accountApi from "./account/account-api";
import securityApi from "./security/security-api";
import teamApi from "./team/team-api";

/**
 * /superAdmin - Qwiksoo staff only. Every route under this folder must be behind
 * platformAuthMiddleware or listed in scripts/check-route-guards.ts with a reason.
 */
const router = Router();

router.use("/auth", platformAuthApi);
router.use("/team", teamApi);
router.use("/security", securityApi);
router.use("/integrations", integrationsApi);
router.use("/email-templates", emailTemplatesApi);
router.use("/app-versions", appVersionsApi);
router.use("/error-logs", errorLogsApi);
router.use("/monitoring", monitoringApi);
router.use("/server-health", serverHealthApi);
router.use("/health", healthApi);
router.use("/migrations", migrationsApi);
router.use("/seed", seedApi);
router.use("/account", accountApi);

export default router;
