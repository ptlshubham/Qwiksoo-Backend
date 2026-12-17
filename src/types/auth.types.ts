import type { platform_role } from "@prisma/client";

/** A signed-in company user, as authMiddleware loads it from the database. No password hash. */
export interface AuthUser {
  id: string;
  /** The tenant. The only companyId a handler may use - SECURITY_RULES.md §3. */
  companyId: string;
  roleId: string | null;
  email: string;
  firstName: string;
  lastName: string | null;
}

/** A signed-in Qwiksoo staff member, as platformAuthMiddleware loads it. */
export interface PlatformUser {
  id: string;
  email: string;
  name: string;
  role: platform_role;
}
