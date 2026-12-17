import { Router } from "express";
import { authMiddleware } from "../../../../middleware/auth.middleware";
import { requirePermission } from "../../../../middleware/permission.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { currentUser } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { idParamSchema, type IdParam } from "../../../../validations/common.validation";
import {
  createUserBodySchema,
  listUsersQuerySchema,
  updateUserBodySchema,
  type CreateUserBody,
  type ListUsersQuery,
  type UpdateUserBody,
} from "../../../../validations/team/users.validation";
import { createUser, deleteUser, getUser, listUsers, updateUser } from "./users-handler";

// Mounted at /team/users. REFERENCE MODULE - see users-handler.ts for the data rules.
const router = Router();

// Guard first, so every route written below it is protected. check:route-guards enforces that
// routes come after this line.
router.use(authMiddleware);

// Serves only the Team screen. If an assignee picker elsewhere needs this list, switch to
// requireAnyPermission([...every screen's permission]) - SECURITY_RULES.md §5.
router.get("/", requirePermission("team.users.view"), validate({ query: listUsersQuerySchema }), async (req, res) => {
  const { companyId } = currentUser(req);
  successResponse(res, "Users", await listUsers(companyId, req.query as unknown as ListUsersQuery));
});

router.get("/:id", requirePermission("team.users.view"), validate({ params: idParamSchema }), async (req, res) => {
  const { companyId } = currentUser(req);
  const { id } = req.params as IdParam;
  successResponse(res, "User", await getUser(companyId, id));
});

router.post("/", requirePermission("team.users.create_update"), validate({ body: createUserBodySchema }), async (req, res) => {
  const { companyId } = currentUser(req);
  successResponse(res, "User created", await createUser(companyId, req.body as CreateUserBody), 201);
});

router.patch(
  "/:id",
  requirePermission("team.users.create_update"),
  validate({ params: idParamSchema, body: updateUserBodySchema }),
  async (req, res) => {
    const actor = currentUser(req);
    const { id } = req.params as IdParam;
    successResponse(res, "User updated", await updateUser(actor.companyId, actor.id, id, req.body as UpdateUserBody));
  }
);

router.delete("/:id", requirePermission("team.users.delete"), validate({ params: idParamSchema }), async (req, res) => {
  const actor = currentUser(req);
  const { id } = req.params as IdParam;
  await deleteUser(actor.companyId, actor.id, id);
  successResponse(res, "User removed");
});

export default router;
