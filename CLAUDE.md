# CLAUDE.md - Qwiksoo Backend

Instructions for any AI assistant working in this repository. Read these before writing code.

Stack: Node 22, TypeScript (strict), Express 5, Prisma 6 + PostgreSQL, zod 4.

## 1. Security rules are mandatory

**Read [docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md) before adding or changing
any route.** It gives the middleware chain for every case, the traps, and a pre-merge checklist.

There is **no global authentication middleware**. A new route is unprotected until you protect it,
and `npm run check:route-guards` fails the build when you don't.

The three rules that catch most mistakes:

1. The tenant comes from `currentUser(req).companyId`, never from the query, body or URL.
2. There is no optional authentication. A route is guarded, or public and listed with a reason.
3. A company owner is not platform staff. Two tables, two secrets, two middlewares (§4).

Also on every route you add or change (section numbers are SECURITY_RULES.md):

- **Guard first:** `router.use(authMiddleware)` on the line after `Router()`, then
  `requirePermission("…")` per route. `/superAdmin` uses `platformAuthMiddleware`. A route that
  more than one screen calls uses `requireAnyPermission([...])`. (§1, §2, §5)
- **Scope the write itself:** `update({ where: { id, companyId, isDeleted: false } })`. A scoped
  check followed by an unscoped write is still exploitable. Another company's id must come back
  404, never 403. (§3)
- **Check relation ids** from the request (roleId, projectId, assigneeId) against the same
  company before using them. (§3)
- **Validate input** on every route with `validate({ params, query, body })`
  (`src/middleware/validation.middleware.ts`) and a zod schema in `src/validations/`. No
  hand-written `if (!x) return` chains. Never spread the raw request into Prisma. (§3)
- **Rate-limit** anything unauthenticated, anything that checks a credential, sends email or SMS,
  or costs money. The limiters are in `src/middleware/rate-limit.middleware.ts`. (§6)
- **Public webhooks and OAuth callbacks** verify the provider signature or `state`. Public share
  links use an unguessable token. (§1)
- **No `$queryRawUnsafe` / `$executeRawUnsafe`.** Use tagged `$queryRaw`.
- **Errors:** throw the typed errors in `src/utils/api-errors.ts`. Never put an exception's
  message in a response. Sign-in never reveals whether an account exists. (§9)
- **Logs:** `logger` only, never `console`. Never log tokens, passwords, API keys, full request
  bodies or personal data - log ids. (§9)
- **Never return** a password hash or token: `select` explicit fields.
- **Before merge:** test with a second company's account, and run `/security-review` on any
  change that touches auth, permissions, tokens, raw SQL, uploads or a public endpoint. (§10)

## 2. Before you push

```bash
npm run check:all     # typecheck + route-guards + permission-names + code-rules + error-sanitizer
npm run check:audit   # dependency advisories (needs network)
```

CI (`.github/workflows/ci.yml`) runs all of them and every one is a hard failure. The baseline is
clean - **zero** type errors, zero findings - so anything that fails is yours. Fix the code; do not
weaken a check to make it pass.

## 3. Where things go

```
src/server.ts                                                   boot: connect DB, listen, shut down
src/app.ts                                                      global middleware, in a fixed order (SECURITY_RULES.md §8)
src/config/env.ts                                               the only reader of process.env - validated at boot
src/config/dbPrisma.ts                                          the only PrismaClient
src/routes/index.ts                                             mounts each domain aggregator
src/routes/api-webapp/<domain>/<domain>.routing.ts              domain aggregator
src/routes/api-webapp/<domain>/<feature>/<feature>-api.ts       routes: guard, validate, call the handler, respond
src/routes/api-webapp/<domain>/<feature>/<feature>-handler.ts   business logic + Prisma
src/routes/api-webapp/superAdmin/                               platform staff routes only
src/middleware/                                                 guards
src/services/                                                   shared services (auth, rbac, ...)
src/validations/<domain>/                                       zod schemas + inferred types
src/db/seed-data/permissions.json                               every permission name
src/types/                                                      shared types, Express request augmentation
src/utils/                                                      logger, errors, responses, request context
scripts/check-*.ts                                              the CI gates
docs/                                                           security, permissions
```

**Copy the reference module** for any new tenant feature:
`src/routes/api-webapp/team/users/` (api + handler) and `src/validations/team/users.validation.ts`.

**Code rules** (most are enforced by `check:code-rules`):

- No Prisma in `-api.ts`; no `req` / `res` in `-handler.ts`. Handlers take `companyId` as their
  first parameter.
- Responses go through `successResponse` (`src/utils/responseHandler.ts`).
- Express 5 forwards thrown and rejected errors to `errorHandler` - **no try/catch in routes, no
  asyncHandler**. Throw the typed errors in `src/utils/api-errors.ts`.
- Import Prisma only from `src/config/dbPrisma`. Never `new PrismaClient()`.
- Every tenant query filters `companyId` **and** `isDeleted: false`. Multi-row writes go in
  `$transaction`.
- Read the signed-in user with `currentUser(req)` / `currentPlatformUser(req)`, never `req.user!`.
- Cast validated input to its schema type: `req.body as CreateUserBody`, `req.params as IdParam`.

## 4. Same change, every time

A change that skips a row below is not finished.

| You add or change… | Also do |
|---|---|
| a route | the chain from SECURITY_RULES.md §1; a public one goes in `PUBLIC_ROUTES` in `scripts/check-route-guards.ts` with a reason |
| a permission | [docs/permissions/ADDING_A_PERMISSION.md](docs/permissions/ADDING_A_PERMISSION.md) - add it to `permissions.json`, seed it in every environment before the code that checks it ships |
| a table | `companyId` + `isDeleted` if tenant-owned, `@db.Uuid` ids, a migration via `npm run prisma:migrate -- --name <what>` (commit the SQL) |
| a domain | `<domain>.routing.ts` and one line in `src/routes/index.ts` |
| an env var | `src/config/env.ts` (validated, with a default only if one is safe), `.env.example`, and a PR callout |
| a dependency | `npm run check:audit` - accept an advisory only with a reason in `scripts/check-audit.ts` |
| a cookie-authenticated or browser-called public POST | it is covered by `validateRequestOrigin`. A webhook that cannot send our Origin goes in `EXEMPT_PREFIXES` with how it is authenticated instead |
| anything from SECURITY_RULES.md §12 (uploads, rich text, sign-up, client logins, ...) | design the control described there first; update §12 when it is built |

The PR description lists every manual deploy step: migrations, `db:seed` for new permissions, env
values. The PR template has the checklist.

## 5. Contracts the frontend depends on

- Permission denied → **403**. A resource the caller may not see (another company's) → **404**.
  Never 401 for either: a 401 makes the portal refresh the session or sign out.
- `409 REFRESH_IN_PROGRESS` from `/auth/refresh-token` means another tab just refreshed: retry once.
- Success: `{ success: true, message, data }`. Failure: `{ success: false, code, message, requestId }`.
  Add fields freely; never rename or remove one a client reads.
- `GET /auth/me` → `data.permissions` is what the portal builds menus from.

## 6. Working style

- **Ask before assuming.** If a request has more than one reading, say so instead of picking one.
- **Smallest change that solves the problem.** No speculative abstractions, no unrequested
  "improvements" to adjacent code, no error handling for impossible cases.
- **Match the surrounding style**, even where you would write it differently.
- **Clean up only your own mess.** Remove imports your change orphaned (`noUnusedLocals` is on).
- **Verify before asserting.** Read the route in full before calling it unprotected.
- **Do not touch git.** No branches, commits or pushes unless asked in that same message.
- **Never print a secret**, even to prove one exists. Write
  `Sensitive credential detected in configuration. Value intentionally redacted.`
- **Check the diff after any scripted edit.** `git diff --stat` is the authority, and every
  changed line should trace back to what was asked.

## 7. Related

| Document | What it covers |
|---|---|
| [docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md) | the security standard - start here for any route work |
| [docs/permissions/ADDING_A_PERMISSION.md](docs/permissions/ADDING_A_PERMISSION.md) | where permission names come from and how one reaches each environment |
| [README.md](README.md) | setup and scripts |
