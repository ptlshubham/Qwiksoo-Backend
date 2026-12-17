## What and why

<!-- One paragraph. Link the issue. -->

## Manual deploy steps

<!-- SQL / migration to run, `npm run db:seed` for new permissions, new env vars. "None" if none. -->

## Security checklist (docs/security/SECURITY_RULES.md §10)

**Every route added or changed**

- [ ] Has `authMiddleware` (or `platformAuthMiddleware` under `/superAdmin`), or is in `PUBLIC_ROUTES` in `scripts/check-route-guards.ts` with a reason
- [ ] Takes the tenant from `currentUser(req).companyId`, never from query/body/params
- [ ] Has `validateCompanyAccess` if the request must carry a `companyId`
- [ ] Scopes the `where` of every read **and every write** by `companyId` and `isDeleted: false`
- [ ] Checks any relation id from the request (roleId, projectId, ...) belongs to the same company
- [ ] Validates params, query and body with `validate({ ... })` and a zod schema
- [ ] Has a rate limiter if it is unauthenticated, checks a credential, sends a message or costs money
- [ ] Uses a permission name that is in `src/db/seed-data/permissions.json`
- [ ] Uses `requireAnyPermission` if more than one screen calls it
- [ ] Returns explicit fields (`select`), never a password hash or token

**Before pushing**

- [ ] `npm run check:all` passes
- [ ] `npm run check:audit` passes
- [ ] No secret, token or credential in the diff
- [ ] Tested with a **second company's account** that the change cannot see or change the first one's data
