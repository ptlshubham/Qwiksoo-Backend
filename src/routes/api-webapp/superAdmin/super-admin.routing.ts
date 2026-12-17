import { Router } from "express";
import platformAuthApi from "./auth/platform-auth-api";
import companiesApi from "./companies/companies-api";

/**
 * /superAdmin - Qwiksoo staff only. Every route under this folder must be behind
 * platformAuthMiddleware or listed in scripts/check-route-guards.ts with a reason.
 */
const router = Router();

router.use("/auth", platformAuthApi);
router.use("/companies", companiesApi);

export default router;
