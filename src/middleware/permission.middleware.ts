import type { RequestHandler } from "express";
import { hasAnyPermission } from "../services/rbac/permission-check.service";
import { ForbiddenError } from "../utils/api-errors";
import { currentUser } from "../utils/request-context";

/**
 * Permission guards for company routes. Must come after authMiddleware.
 *
 * Pass names as string literals that exist in src/db/seed-data/permissions.json -
 * `npm run check:permission-names` reads them from the source and fails the build on an
 * unknown or non-literal name. An unknown name denies everyone, forever.
 *
 * An endpoint more than one screen calls (a dropdown source, a shared lookup) takes
 * requireAnyPermission with every one of those screens' permissions - SECURITY_RULES.md §5.
 */

export function requirePermission(permission: string): RequestHandler {
  return requireAnyPermission([permission]);
}

export function requireAnyPermission(permissions: string[]): RequestHandler {
  if (permissions.length === 0) throw new Error("requireAnyPermission needs at least one permission name");

  return async (req, _res, next) => {
    const user = currentUser(req);
    if (!(await hasAnyPermission(user, permissions))) {
      throw new ForbiddenError("You do not have permission to do this.", "PERMISSION_DENIED");
    }
    next();
  };
}
