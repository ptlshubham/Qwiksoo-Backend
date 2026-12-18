import { Router } from "express";
import { platformAuthMiddleware, requireSuperAdmin } from "../../../../middleware/platform-auth.middleware";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { runDatabaseSeed } from "./seed-handler";

// Mounted at /superAdmin/seed. Runs src/db/seed.ts (npm run db:seed) in full; it is idempotent.
const router = Router();

router.use(platformAuthMiddleware);

router.post("/", requireSuperAdmin, async (req, res) => {
  successResponse(res, "Seeder finished", await runDatabaseSeed(currentPlatformUser(req), sessionMeta(req)));
});

export default router;
