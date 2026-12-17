import { Router } from "express";
import authRouting from "./api-webapp/auth/auth.routing";
import superAdminRouting from "./api-webapp/superAdmin/super-admin.routing";
import teamRouting from "./api-webapp/team/team.routing";

/**
 * Mounts each domain's aggregator. A new domain gets a `<domain>.routing.ts` and one line here;
 * a new feature gets one line in its domain's aggregator.
 *
 * Nothing here authenticates. Each `-api.ts` file guards itself (CLAUDE.md §1).
 */
const router = Router();

router.use("/auth", authRouting);
router.use("/team", teamRouting);
router.use("/superAdmin", superAdminRouting);

export default router;
