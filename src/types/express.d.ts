import type { AuthUser, PlatformUser } from "./auth.types";

declare global {
  namespace Express {
    interface Request {
      /** Correlation id, set by requestId middleware on every request. */
      requestId?: string;

      /** Set only by authMiddleware. Read it through currentUser(req). */
      user?: AuthUser;
      /** Session id (`jti`) of the company user's access token. */
      sessionJti?: string;

      /** Set only by platformAuthMiddleware. Read it through currentPlatformUser(req). */
      platformUser?: PlatformUser;
      /** Session id (`jti`) of the platform access token. */
      platformSessionJti?: string;

      /** Set by validateCompanyAccess once a companyId in the request matched the caller's. */
      validatedCompanyId?: string;
    }
  }
}

export {};
