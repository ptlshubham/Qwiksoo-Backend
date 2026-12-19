import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { applyMigration, checkMigration, listMigrations } from "./migrations-handler";

// Mounted at /superAdmin/migrations. Each migration is a function in migrations-handler.ts.
const router = Router();

router.use(platformAuthMiddleware);

const nameParam = z.object({ name: z.string().max(64).regex(/^[a-z0-9-]+$/, "Invalid migration name") });
type NameParam = z.infer<typeof nameParam>;

router.get("/", requireAdminPermission("system.migrations.view"), async (_req, res) => {
  successResponse(res, "Migrations", await listMigrations());
});

router.get("/:name/check", requireAdminPermission("system.migrations.view"), validate({ params: nameParam }), async (req, res) => {
  successResponse(res, "Migration check", await checkMigration((req.params as NameParam).name));
});

router.post("/:name/apply", requireAdminPermission("system.migrations.create_update"), validate({ params: nameParam }), async (req, res) => {
  const result = await applyMigration((req.params as NameParam).name, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Migration applied", result);
});

export default router;
