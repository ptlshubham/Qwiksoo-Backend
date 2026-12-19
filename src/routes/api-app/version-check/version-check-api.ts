import { Router } from "express";
import { z } from "zod";
import { versionCheckLimiter } from "../../../middleware/rate-limit.middleware";
import { validate } from "../../../middleware/validation.middleware";
import { VERSION_PATTERN } from "../../../services/app-version/app-version.service";
import { successResponse } from "../../../utils/responseHandler";
import { checkAppVersion } from "./version-check-handler";

// Mounted at /app/version-check.
const router = Router();

const checkQuery = z.object({
  // React Native's Platform.OS is lower case.
  platform: z.string().trim().toUpperCase().pipe(z.enum(["ANDROID", "IOS"])),
  version: z.string().trim().regex(VERSION_PATTERN, "Use a version like 1.0.0"),
  /** A random id the app makes once and keeps. Without it, partly rolled out releases are not offered. */
  installId: z.uuid("Invalid id").optional(),
});

// Public on purpose: the app asks before anyone signs in.
router.get("/", versionCheckLimiter, validate({ query: checkQuery }), async (req, res) => {
  const { platform, version, installId } = req.query as unknown as z.infer<typeof checkQuery>;
  successResponse(res, "Version check", await checkAppVersion(platform, version, installId));
});

export default router;
