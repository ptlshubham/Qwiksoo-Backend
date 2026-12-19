import { Router } from "express";
import appRouting from "./api-app/app.routing";
import filesRouting from "./api-webapp/files/files.routing";
import superAdminRouting from "./api-webapp/superAdmin/super-admin.routing";

/**
 * Mounts each domain's aggregator. A new domain gets a `<domain>.routing.ts` and one line here;
 * a new feature gets one line in its domain's aggregator.
 *
 * Nothing here authenticates. Each `-api.ts` file guards itself (CLAUDE.md §1).
 */
const router = Router();

router.use("/superAdmin", superAdminRouting);
router.use("/files", filesRouting);
router.use("/app", appRouting);

export default router;
