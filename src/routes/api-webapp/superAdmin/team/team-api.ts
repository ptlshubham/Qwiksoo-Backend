import { Router } from "express";
import { z } from "zod";
import {
  forgetAdminPermissions,
  platformAuthMiddleware,
  requireAdminPermission,
  requireAnyAdminPermission,
} from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { cancelInvite, writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import { BusinessLogicError, ConflictError, ForbiddenError, ValidationError } from "../../../../utils/api-errors";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import {
  emailSchema,
  idParamSchema,
  paginationQuerySchema,
  searchTermSchema,
  type IdParam,
} from "../../../../validations/common.validation";
import {
  assertKeepsASuperAdmin,
  assignableRole,
  countRoleMembers,
  createInvitedEmployee,
  createRole,
  deleteEmployee,
  deleteRole,
  editableRole,
  findEmployeeByEmail,
  getEmployee,
  getRole,
  isRoleNameTaken,
  listEmployees,
  listPermissions,
  listRoles,
  manageableEmployee,
  permissionIdsFor,
  sendAdminInvite,
  setEmployeeStatus,
  setRolePermissions,
  updateEmployee,
  updateRole,
  type EmployeeListQuery,
} from "./team-handler";

// Mounted at /superAdmin/team: roles, the permission list and employees.
const router = Router();

router.use(platformAuthMiddleware);

const DEPARTMENTS = ["LEADERSHIP", "OPERATIONS", "SUPPORT", "CONTENT", "FINANCE", "ENGINEERING"] as const;
const nonEmpty = (body: object) => Object.keys(body).length > 0;

const roleName = z.string().trim().min(1, "Required").max(100);
const roleDescription = z.string().trim().max(255);
const permissionNames = z.array(z.string().max(150)).max(500);
const createRoleBody = z.object({
  name: roleName,
  description: roleDescription.default(""),
  copyFromRoleId: z.uuid("Invalid role").optional(),
  permissions: permissionNames.optional(),
});
const updateRoleBody = z.object({ name: roleName, description: roleDescription }).partial().refine(nonEmpty, "Nothing to update");
const rolePermissionsBody = z.object({ permissions: permissionNames });

const personName = z.string().trim().min(1, "Required").max(150);
const phone = z.string().trim().max(20).regex(/^\+?[\d\s-]{6,20}$/, "Enter a valid phone number");
const jobTitle = z.string().trim().max(100);
const listEmployeesQuery = paginationQuerySchema.extend({
  search: searchTermSchema,
  status: z.enum(["INVITED", "ACTIVE", "SUSPENDED"]).optional(),
  roleId: z.uuid("Invalid role").optional(),
  department: z.enum(DEPARTMENTS).optional(),
});
const inviteBody = z.object({
  name: personName,
  email: emailSchema,
  roleId: z.uuid("Invalid role"),
  department: z.enum(DEPARTMENTS),
  phone: phone.nullable().optional(),
  jobTitle: jobTitle.nullable().optional(),
});
const updateEmployeeBody = z
  .object({ name: personName, phone: phone.nullable(), jobTitle: jobTitle.nullable(), department: z.enum(DEPARTMENTS), roleId: z.uuid("Invalid role") })
  .partial()
  .refine(nonEmpty, "Nothing to update");
const employeeStatusBody = z.object({ status: z.enum(["ACTIVE", "SUSPENDED"]) });

type CreateRoleBody = z.infer<typeof createRoleBody>;
type UpdateRoleBody = z.infer<typeof updateRoleBody>;
type RolePermissionsBody = z.infer<typeof rolePermissionsBody>;
type InviteBody = z.infer<typeof inviteBody>;
type UpdateEmployeeBody = z.infer<typeof updateEmployeeBody>;
type EmployeeStatusBody = z.infer<typeof employeeStatusBody>;

// ---------------------------------------------------------------- permissions and roles

router.get("/permissions", requireAnyAdminPermission(["team.roles.view", "team.roles.create_update"]), async (_req, res) => {
  successResponse(res, "Permissions", await listPermissions());
});

// The employees screen reads roles for its role picker too.
router.get("/roles", requireAnyAdminPermission(["team.roles.view", "team.employees.view"]), async (_req, res) => {
  successResponse(res, "Roles", await listRoles());
});

router.get("/roles/:id", requireAdminPermission("team.roles.view"), validate({ params: idParamSchema }), async (req, res) => {
  const role = await getRole((req.params as IdParam).id);
  if (!role) throw new ValidationError("Role not found", "id");
  successResponse(res, "Role", role);
});

router.post("/roles", requireAdminPermission("team.roles.create_update"), validate({ body: createRoleBody }), async (req, res) => {
  const actor = currentPlatformUser(req);
  const body = req.body as CreateRoleBody;
  if (await isRoleNameTaken(body.name)) throw new ConflictError("A role with this name already exists. Choose another name.");

  let names = body.permissions;
  if (!names && body.copyFromRoleId) {
    const source = await getRole(body.copyFromRoleId);
    if (!source) throw new ValidationError("The role to copy was not found", "copyFromRoleId");
    names = source.permissions;
  }
  const permissionIds = await permissionIdsFor(actor, names ?? []);
  const role = await createRole({ name: body.name, description: body.description, permissionIds }, actor, sessionMeta(req));
  successResponse(res, "Role created", role, 201);
});

router.patch(
  "/roles/:id",
  requireAdminPermission("team.roles.create_update"),
  validate({ params: idParamSchema, body: updateRoleBody }),
  async (req, res) => {
    const { id } = req.params as IdParam;
    const body = req.body as UpdateRoleBody;
    await editableRole(id);
    if (body.name && (await isRoleNameTaken(body.name, id))) {
      throw new ConflictError("A role with this name already exists. Choose another name.");
    }
    successResponse(res, "Role updated", await updateRole(id, body, currentPlatformUser(req), sessionMeta(req)));
  }
);

router.put(
  "/roles/:id/permissions",
  requireAdminPermission("team.roles.create_update"),
  validate({ params: idParamSchema, body: rolePermissionsBody }),
  async (req, res) => {
    const actor = currentPlatformUser(req);
    const { id } = req.params as IdParam;
    const role = await editableRole(id);
    if (!actor.isSuperAdmin && role.id === actor.roleId) {
      throw new ForbiddenError("You can't change your own role's permissions.", "PERMISSION_DENIED");
    }
    const permissionIds = await permissionIdsFor(actor, (req.body as RolePermissionsBody).permissions);
    const updated = await setRolePermissions(id, permissionIds, actor, sessionMeta(req));
    await forgetAdminPermissions();
    successResponse(res, "Permissions saved", updated);
  }
);

router.delete("/roles/:id", requireAdminPermission("team.roles.delete"), validate({ params: idParamSchema }), async (req, res) => {
  const role = await editableRole((req.params as IdParam).id);
  if ((await countRoleMembers(role.id)) > 0) throw new BusinessLogicError("Move everyone in this role to another role first.");
  await deleteRole(role, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Role deleted", { id: role.id });
});

// ---------------------------------------------------------------- employees

router.get("/employees", requireAdminPermission("team.employees.view"), validate({ query: listEmployeesQuery }), async (req, res) => {
  successResponse(res, "Employees", await listEmployees(req.query as unknown as EmployeeListQuery));
});

router.get("/employees/:id", requireAdminPermission("team.employees.view"), validate({ params: idParamSchema }), async (req, res) => {
  successResponse(res, "Employee", await getEmployee((req.params as IdParam).id));
});

router.post("/employees/invite", requireAdminPermission("team.employees.create_update"), validate({ body: inviteBody }), async (req, res) => {
  const actor = currentPlatformUser(req);
  const body = req.body as InviteBody;
  await assignableRole(actor, body.roleId);

  const existing = await findEmployeeByEmail(body.email);
  if (existing && !existing.isDeleted) {
    throw new ConflictError("Someone on the team already uses this email. Search for them in the list instead.");
  }
  const employee = await createInvitedEmployee(body, existing?.id ?? null, actor, sessionMeta(req));
  await sendAdminInvite(employee);
  successResponse(res, "Invite sent", employee, 201);
});

router.post(
  "/employees/:id/resend-invite",
  requireAdminPermission("team.employees.create_update"),
  validate({ params: idParamSchema }),
  async (req, res) => {
    const actor = currentPlatformUser(req);
    const employee = await manageableEmployee(actor, (req.params as IdParam).id);
    if (employee.status !== "INVITED") throw new BusinessLogicError("This person has already accepted their invite.");

    await sendAdminInvite(employee);
    await writeAuditLog({
      actor,
      category: "USERS",
      action: "Resent invite",
      targetType: "admin_user",
      targetId: employee.id,
      targetLabel: employee.email,
      meta: sessionMeta(req),
    });
    successResponse(res, "Invite sent again", { id: employee.id });
  }
);

router.patch(
  "/employees/:id",
  requireAdminPermission("team.employees.create_update"),
  validate({ params: idParamSchema, body: updateEmployeeBody }),
  async (req, res) => {
    const actor = currentPlatformUser(req);
    const body = req.body as UpdateEmployeeBody;
    const employee = await manageableEmployee(actor, (req.params as IdParam).id);

    const roleChanges = body.roleId !== undefined && body.roleId !== employee.role.id;
    if (roleChanges && body.roleId) {
      if (employee.id === actor.id) throw new BusinessLogicError("You cannot change your own role.");
      const role = await assignableRole(actor, body.roleId);
      if (!role.isLocked) await assertKeepsASuperAdmin(employee);
    }

    const updated = await updateEmployee(employee.id, roleChanges ? body : { ...body, roleId: undefined }, actor, sessionMeta(req));
    if (roleChanges) await forgetAdminPermissions(employee.id);
    successResponse(res, "Employee updated", updated);
  }
);

router.patch(
  "/employees/:id/status",
  requireAdminPermission("team.employees.create_update"),
  validate({ params: idParamSchema, body: employeeStatusBody }),
  async (req, res) => {
    const actor = currentPlatformUser(req);
    const { status } = req.body as EmployeeStatusBody;
    const employee = await manageableEmployee(actor, (req.params as IdParam).id);

    if (employee.id === actor.id) throw new BusinessLogicError("You cannot change your own status.");
    if (employee.status === "INVITED") throw new BusinessLogicError("This person hasn't accepted their invite yet.");
    if (status === "SUSPENDED") await assertKeepsASuperAdmin(employee);

    const updated = await setEmployeeStatus(employee.id, status, actor, sessionMeta(req));
    await forgetAdminPermissions(employee.id);
    successResponse(res, status === "SUSPENDED" ? "Employee suspended" : "Employee restored", updated);
  }
);

router.delete("/employees/:id", requireAdminPermission("team.employees.delete"), validate({ params: idParamSchema }), async (req, res) => {
  const actor = currentPlatformUser(req);
  const employee = await manageableEmployee(actor, (req.params as IdParam).id);
  if (employee.id === actor.id) throw new BusinessLogicError("You cannot remove your own account.");
  await assertKeepsASuperAdmin(employee);

  await deleteEmployee(employee, actor, sessionMeta(req));
  await cancelInvite(employee.id);
  await forgetAdminPermissions(employee.id);
  successResponse(res, "Employee removed", { id: employee.id });
});

export default router;
