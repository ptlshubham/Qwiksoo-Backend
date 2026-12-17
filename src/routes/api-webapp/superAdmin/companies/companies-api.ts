import { Router } from "express";
import { platformAuthMiddleware, requirePlatformRole } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { currentPlatformUser } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { idParamSchema, type IdParam } from "../../../../validations/common.validation";
import {
  companyStatusBodySchema,
  listCompaniesQuerySchema,
  type CompanyStatusBody,
  type ListCompaniesQuery,
} from "../../../../validations/super-admin/companies.validation";
import { listCompanies, setCompanyStatus } from "./companies-handler";

// Mounted at /superAdmin/companies. Platform staff only.
const router = Router();

router.use(platformAuthMiddleware);

router.get("/", validate({ query: listCompaniesQuerySchema }), async (req, res) => {
  successResponse(res, "Companies", await listCompanies(req.query as unknown as ListCompaniesQuery));
});

router.patch(
  "/:id/status",
  requirePlatformRole("SUPER_ADMIN"),
  validate({ params: idParamSchema, body: companyStatusBodySchema }),
  async (req, res) => {
    const actor = currentPlatformUser(req);
    const { id } = req.params as IdParam;
    const { isActive } = req.body as CompanyStatusBody;
    successResponse(res, "Company status updated", await setCompanyStatus(actor.id, id, isActive));
  }
);

export default router;
