import type { RequestHandler } from "express";
import { NotFoundError, ValidationError } from "../utils/api-errors";
import { logger } from "../utils/logger";
import { currentUser } from "../utils/request-context";

/**
 * For the rare route that must carry a companyId in the URL, query or body. Prefer not to:
 * take the tenant from currentUser(req).companyId and the problem does not exist.
 *
 * Checks the supplied companyId against the caller's own and answers 404 on a mismatch - the
 * same answer as for a company that does not exist, so ids cannot be probed. On success the
 * handler reads req.validatedCompanyId, never the raw request field (check:code-rules
 * enforces that).
 *
 * Must come after authMiddleware.
 */
export const validateCompanyAccess: RequestHandler = (req, _res, next) => {
  const user = currentUser(req);
  const requested = req.params?.companyId ?? req.query?.companyId ?? req.body?.companyId;

  if (typeof requested !== "string" || !requested) {
    throw new ValidationError("companyId is required", "companyId");
  }

  if (requested !== user.companyId) {
    logger.warn("[SECURITY] cross-company access attempt", {
      userId: user.id,
      method: req.method,
      path: req.path,
      requestId: req.requestId,
    });
    throw new NotFoundError();
  }

  req.validatedCompanyId = user.companyId;
  next();
};
