## What and why

<!-- One paragraph. Link the issue. -->

## Manual deploy steps

<!-- `npm run prisma:push` for schema changes, SQL to run, `npm run db:seed` for new permissions, new env vars. "None" if none. -->

## Security checklist (docs/security/SECURITY_RULES.md §10)

**Every route added or changed**

- [ ] Has `platformAuthMiddleware` (every route under `/superAdmin`), or is in `PUBLIC_ROUTES` in `scripts/check-route-guards.ts` with a reason
- [ ] Scopes the `where` of every read **and every write** by `isDeleted: false` where the table has it
- [ ] Checks any relation id from the request (roleId, ...) exists and is not deleted
- [ ] Validates params, query and body with `validate({ ... })` and a zod schema
- [ ] Has a rate limiter if it is unauthenticated, checks a credential, sends a message or costs money
- [ ] Uses a permission name that is in `src/db/seed-data/admin-permissions.json`
- [ ] Uses `requireAnyAdminPermission` if more than one screen calls it
- [ ] Returns explicit fields (`select`), never a password hash or token

**Before pushing**

- [ ] `npm run check:all` passes
- [ ] `npm run check:audit` passes
- [ ] No secret, token or credential in the diff
- [ ] Tested with a staff account whose role lacks the permission: the route answers 403
