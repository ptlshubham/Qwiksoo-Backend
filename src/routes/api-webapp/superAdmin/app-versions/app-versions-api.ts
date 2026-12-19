import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { VERSION_PATTERN } from "../../../../services/app-version/app-version.service";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { idParamSchema, paginationQuerySchema, searchTermSchema, type IdParam } from "../../../../validations/common.validation";
import {
  addRelease,
  listPlatforms,
  listReleases,
  setReleaseRollout,
  setReleaseStatus,
  setReleaseUpdateType,
  type NewRelease,
  type ReleaseQuery,
} from "./app-versions-handler";

// Mounted at /superAdmin/app-versions: versions of the users' mobile app. It reads them from GET /app/version-check.
const router = Router();

router.use(platformAuthMiddleware);

const platform = z.enum(["ANDROID", "IOS"]);
const updateType = z.enum(["OPTIONAL", "RECOMMENDED", "REQUIRED"]);
const rolloutPercent = z.number().int().min(1).max(100);

const releasesQuery = paginationQuerySchema.extend({
  platform: platform.optional(),
  status: z.enum(["LIVE", "ROLLING_OUT", "PAUSED", "DEPRECATED"]).optional(),
  search: searchTermSchema,
});
const releaseBody = z.object({
  platform,
  version: z.string().trim().regex(VERSION_PATTERN, "Use three numbers with dots, like 2.6.2"),
  build: z.number().int().min(1).max(2_100_000_000),
  updateType,
  rolloutPercent,
  notes: z.string().trim().min(1, "Write what changed").max(500),
});
const statusBody = z.object({ status: z.enum(["ROLLING_OUT", "PAUSED", "DEPRECATED"]) });
const rolloutBody = z.object({ rolloutPercent });
const updateTypeBody = z.object({ updateType });

type StatusBody = z.infer<typeof statusBody>;
type RolloutBody = z.infer<typeof rolloutBody>;
type UpdateTypeBody = z.infer<typeof updateTypeBody>;

router.get("/platforms", requireAdminPermission("system.app_versions.view"), async (_req, res) => {
  successResponse(res, "App platforms", await listPlatforms());
});

router.get("/releases", requireAdminPermission("system.app_versions.view"), validate({ query: releasesQuery }), async (req, res) => {
  successResponse(res, "Releases", await listReleases(req.query as unknown as ReleaseQuery));
});

router.post("/releases", requireAdminPermission("system.app_versions.create_update"), validate({ body: releaseBody }), async (req, res) => {
  successResponse(res, "Release added", await addRelease(req.body as NewRelease, currentPlatformUser(req), sessionMeta(req)), 201);
});

router.post(
  "/releases/:id/status",
  requireAdminPermission("system.app_versions.create_update"),
  validate({ params: idParamSchema, body: statusBody }),
  async (req, res) => {
    const { status } = req.body as StatusBody;
    successResponse(res, "Release updated", await setReleaseStatus((req.params as IdParam).id, status, currentPlatformUser(req), sessionMeta(req)));
  }
);

router.post(
  "/releases/:id/rollout",
  requireAdminPermission("system.app_versions.create_update"),
  validate({ params: idParamSchema, body: rolloutBody }),
  async (req, res) => {
    const body = req.body as RolloutBody;
    successResponse(res, "Rollout updated", await setReleaseRollout((req.params as IdParam).id, body.rolloutPercent, currentPlatformUser(req), sessionMeta(req)));
  }
);

// REQUIRED on a live release makes it the minimum version.
router.post(
  "/releases/:id/update-type",
  requireAdminPermission("system.app_versions.create_update"),
  validate({ params: idParamSchema, body: updateTypeBody }),
  async (req, res) => {
    const body = req.body as UpdateTypeBody;
    successResponse(res, "Release updated", await setReleaseUpdateType((req.params as IdParam).id, body.updateType, currentPlatformUser(req), sessionMeta(req)));
  }
);

export default router;
