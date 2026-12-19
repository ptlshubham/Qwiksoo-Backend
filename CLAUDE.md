# CLAUDE.md - Qwiksoo Backend

Instructions for any AI assistant working in this repository. Read these before writing code.

Stack: Node 22, TypeScript (strict), Express 5, Prisma 6 + PostgreSQL, zod 4.

## 1. Security rules are mandatory

**Read [docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md) before adding or changing
any route.** It gives the middleware chain for every case, the traps, and a pre-merge checklist.

There is **no global authentication middleware**. A new route is unprotected until you protect it,
and `npm run check:route-guards` fails the build when you don't.

The three rules that catch most mistakes:

1. Every `/superAdmin` route is behind `platformAuthMiddleware`, then a permission guard.
2. There is no optional authentication. A route is guarded, or public and listed with a reason.
3. The portal's permission checks only hide UI. The server checks every one again (§5).

Also on every route you add or change (section numbers are SECURITY_RULES.md):

- **Guard first:** `router.use(platformAuthMiddleware)` on the line after `Router()`, then
  `requireAdminPermission("…")` per route. A route that more than one screen calls uses
  `requireAnyAdminPermission([...])`. `requireSuperAdmin` only where no portal permission fits. (§1, §2, §5)
- **Scope the write itself:** `update({ where: { id, isDeleted: false } })`, so a deleted row comes
  back 404. (§3)
- **Check relation ids** from the request (roleId, ...) exist and are not deleted before using them. (§3)
- **Validate input** on every route with `validate({ params, query, body })`
  (`src/middleware/validation.middleware.ts`) and a zod schema in `src/validations/`. No
  hand-written `if (!x) return` chains. Never spread the raw request into Prisma. (§3)
- **Rate-limit** anything unauthenticated, anything that checks a credential, sends email or SMS,
  or costs money. The limiters are in `src/middleware/rate-limit.middleware.ts`. (§6)
- **Public webhooks and OAuth callbacks** verify the provider signature or `state`. Public share
  links use an unguessable token. (§1)
- **No `$queryRawUnsafe` / `$executeRawUnsafe`.** Use tagged `$queryRaw`.
- **Errors:** throw the typed errors in `src/utils/api-errors.ts`. Never put an exception's
  message in a response. Sign-in never reveals whether an account exists; forgot-password is the one exception (404). (§9)
- **Logs:** `logger` only, never `console`. Never log tokens, passwords, API keys, full request
  bodies or personal data - log ids. (§9)
- **Never return** a password hash or token: `select` explicit fields.
- **Before merge:** test with a staff account whose role lacks the permission, and run
  `/security-review` on any change that touches auth, permissions, tokens, raw SQL, uploads or a
  public endpoint. (§10)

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
src/routes/api-webapp/superAdmin/                               platform staff routes only (layout below)
src/routes/api-app/app.routing.ts                               mounts every feature of the users' mobile app under /app
src/routes/api-app/<feature>/<feature>-api.ts + -handler.ts     the app's APIs, same rules as api-webapp. Never put app routes in api-webapp
src/middleware/                                                 guards
src/services/                                                   shared services (auth, platform-auth, redis, ...)
src/services/integrations/integration.service.ts                provider catalog + checks; getActiveIntegration(service) from Redis
src/services/mail/mail.service.ts                               sendMail(): the only mail sender, through the email integration in use
src/services/mail/email-template.service.ts                     email registry (names + variables); content and rendering
src/services/mail/email-queue.service.ts                        queueTemplateEmail(name, to, vars): how app code sends an email. The worker sends it
src/services/sms/sms.service.ts                                 sendOtpSms(): the only SMS sender, through the SMS integration in use
src/services/storage/storage.service.ts                         uploadFile / fileUrl / deleteFile: local disk or private R2 (FILE_STORAGE); store the key
src/services/storage/avatar.service.ts                          setAvatar / removeAvatar: a staff photo (2 MB), old file dropped
src/services/auth/two-factor.service.ts                         TOTP: new secret + QR, encrypt/decrypt the secret, checkTotp (each code once)
src/middleware/upload.middleware.ts                             singleFile(field, maxBytes): multer in memory, errors become 400s
src/services/error-log/error-store.service.ts                   saves every logger.error() and crash to sys_error_log (System > Error logs)
src/services/health/health-check.service.ts                     API health: what is checked, days and incidents. Add a service in HEALTH_SERVICES
src/services/health/server-health.service.ts                    Monitoring > Server health: every check; runAllChecks() runs both pages' checks
src/services/monitoring/                                        live server, pm2, PostgreSQL and Valkey numbers; requests counted per route
src/socket-server.ts                                            the socket server as its own process (npm run start:socket)
src/services/socket/                                            live updates: notifyChanged(topic), recheckStaffSockets(). Read docs/socket/SOCKET_SERVICE.md first
src/worker.ts                                                   the background jobs as their own process (npm run start:worker)
src/services/queue/                                             addJob(); worker.service.ts holds what each queue does. Read docs/queue/QUEUE_SERVICE.md first
src/services/backup/backup.service.ts                           nightly encrypted database backup to R2 (npm run db:backup)
src/services/platform-auth/admin-auth.service.ts                admin helpers used by more than one superAdmin area
src/cron/<job>.cron.ts                                          only timers that must run without Redis (health checks). Other timed jobs: the maintenance queue
src/validations/<domain>/                                       zod schemas + inferred types
src/db/seed-data/admin-permissions.json                         every admin portal permission, grouped by module
src/db/seed-data/integrations/<NODE_ENV>.json                   integrations db:seed creates, credentials included (git-ignored)
src/db/seed-data/email-templates/<NODE_ENV>.json                starting email template content db:seed creates
src/db/seed.ts                                                  npm run db:admin (sign-in account) | npm run db:seed (all) | -- --admin-only
src/routes/api-webapp/superAdmin/seed/                          POST /superAdmin/seed: the full seed, super admin only (dashboard button)
src/utils/                                                      logger, errors, responses, request context
scripts/check-*.ts                                              the CI gates
docs/                                                           security, permissions
docs/db/qwiksoo.eraserdiagram                                   the ER diagram (Eraser); docs/db/README.md explains it
```

**`superAdmin/<area>/` layout** (auth, team, security, integrations; follow it for every new admin area):

- `<area>-api.ts`: the zod schemas for the area and the routes. No helper functions here.
- `<area>-handler.ts`: the area's constants, its helper functions and all Prisma work
  (selects, writes, `$transaction`, audit rows). Still no `req` / `res` (`check:code-rules`).
- A helper used by more than one area goes in `src/services/platform-auth/admin-auth.service.ts`;
  otherwise it stays in its handler. Prefer fewer files.
- Guard with `platformAuthMiddleware` + `requireAdminPermission("…")` / `requireAnyAdminPermission([...])`
  with names from `admin-permissions.json` (`check:permission-names`).

**Copy the reference area** for any new admin feature:
`src/routes/api-webapp/superAdmin/integrations/` (api + handler).

**Code rules** (most are enforced by `check:code-rules`):

- No Prisma in `-api.ts`; no `req` / `res` in `-handler.ts`.
- Responses go through `successResponse` (`src/utils/responseHandler.ts`).
- Express 5 forwards thrown and rejected errors to `errorHandler` - **no try/catch in routes, no
  asyncHandler**. Throw the typed errors in `src/utils/api-errors.ts`.
- `logger.error(message, { error })` is for real problems: each one shows in System > Error logs. Something
  expected or harmless is `logger.warn`. Pass the Error itself, not its message.
- Import Prisma only from `src/config/dbPrisma`. Never `new PrismaClient()`.
- Queries on a table with `isDeleted` filter `isDeleted: false`. Multi-row writes go in
  `$transaction`.
- Read the signed-in staff member with `currentPlatformUser(req)`, never `req.platformUser!`.
- Cast validated input to its schema type: `req.body as LoginBody`, `req.params as IdParam`.
- **Comments are short.** Comment only when the reason is not obvious from the code. One line
  is best and three lines is the limit. No doc blocks on every function, no comments that restate the code.
- **Redis only through `src/services/redis/`.** Read [docs/redis/REDIS_SERVICE.md](docs/redis/REDIS_SERVICE.md)
  first. Never write a Redis helper in a handler or import `redis` from `src/config/redis`; if a
  function is missing, add a universal one to `redis.service.ts` that takes the key and TTL as parameters.

## 4. Same change, every time

A change that skips a row below is not finished.

| You add or change… | Also do |
|---|---|
| a route | the chain from SECURITY_RULES.md §1; a public one goes in `PUBLIC_ROUTES` in `scripts/check-route-guards.ts` with a reason |
| a permission | [docs/permissions/ADDING_A_PERMISSION.md](docs/permissions/ADDING_A_PERMISSION.md) - add it under its module in `src/db/seed-data/admin-permissions.json` and to the portal's `permissions.config.ts`, seed it in every environment before the code that checks it ships |
| a table | `@db.Uuid` ids, then `npm run prisma:push`; a migration function only when push would lose data (§7) |
| a table, column, type, nullability, enum or relation | update [docs/db/qwiksoo.eraserdiagram](docs/db/qwiksoo.eraserdiagram) to match `schema.prisma` - entity, fields and relationship lines - and the enum, scope or page tables in [docs/db/README.md](docs/db/README.md). Use the module prefix (`admin_`, `market_`, `finance_`, `content_`, `support_`, `sys_`) for new tables and enums |
| a domain | `<domain>.routing.ts` and one line in `src/routes/index.ts` |
| an env var | `src/config/env.ts` (validated, with a default only if one is safe), `.env.example`, `deploy/production.env.example`, and a PR callout |
| data a live portal page shows | `notifyChanged(topic)` after the save is committed ([docs/socket/SOCKET_SERVICE.md](docs/socket/SOCKET_SERVICE.md)) |
| anything that ends a staff session | `recheckStaffSockets()` after the commit, so open sockets close too |
| slow work, or anything that calls another service and nobody waits for | a job in a queue ([docs/queue/QUEUE_SERVICE.md](docs/queue/QUEUE_SERVICE.md)), safe to run twice |
| a Redis function | add it to `redis.service.ts` (universal, key and TTL as parameters) and to the table in [docs/redis/REDIS_SERVICE.md](docs/redis/REDIS_SERVICE.md) |
| a dependency | `npm run check:audit` - accept an advisory only with a reason in `scripts/check-audit.ts` |
| a cookie-authenticated or browser-called public POST | it is covered by `validateRequestOrigin`. A webhook that cannot send our Origin goes in `EXEMPT_PREFIXES` with how it is authenticated instead |
| anything from SECURITY_RULES.md §12 (uploads, rich text, 2FA, ...) | design the control described there first; update §12 when it is built |

The PR description lists every manual deploy step: `prisma:push`, `db:seed` for new permissions, env
values. The PR template has the checklist.

## 5. Contracts the frontend depends on

- Permission denied → **403**. A missing or deleted resource → **404**.
  Never 401 for either: a 401 makes the portal refresh the session or sign out.
- `409 REFRESH_IN_PROGRESS` from `/superAdmin/auth/refresh-token` means another tab just refreshed: retry once.
- Success: `{ success: true, message, data }`. Failure: `{ success: false, code, message, requestId }`.
  Add fields freely; never rename or remove one a client reads.
- `GET /superAdmin/auth/me` → `data.permissions` is what the portal builds menus from.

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

## 7. Database setup and seeding

A fresh or reset database, in this order:

```bash
npx prisma db push --force-reset   # drops every table and recreates them from schema.prisma (all data is lost)
npm run db:admin                   # admin permissions, the Super admin role, one super admin; prints id, email, password
npm run dev
```

Then sign in to the portal with the printed account and press **Run seeder** on the dashboard
(super admin only, `POST /superAdmin/seed`). It runs the same code as `npm run db:seed`:
integrations, email templates and, in development, sample roles, staff and activity.

- Both are idempotent: rows that exist are left alone, so run them again whenever seed data changes.
- Seeded integrations are saved unchecked (Not connected). Press **Verify** on System > Integrations to put one in use.
- `db:admin` prints the password only for the development default (`admin@gmail.com` / `Admin@123`).
  Elsewhere set `SEED_PLATFORM_ADMIN_EMAIL` / `SEED_PLATFORM_ADMIN_PASSWORD` first; it never echoes them.
- **Schema changes use `npm run prisma:push`, not migrations.** Write a migration only when push
  would delete data: it warns about data loss (a dropped or renamed column or table, a narrower type,
  a new required column on a table with rows). Never answer that warning with `--accept-data-loss`.
  Instead add an entry to `MIGRATIONS` in `superAdmin/migrations/migrations-handler.ts` that keeps the
  data (for example `ALTER TABLE ... RENAME COLUMN`, or copy then drop). `check` lists what is still
  needed and `run` does it. Apply it from System > Migrations in every environment, then `prisma:push`.
  Note it in the PR's deploy steps.
- Seed logic lives in `src/db/seed.ts` only. The API route calls `runSeed()`; never copy a seed step into a handler.

## 8. Related

| Document | What it covers |
|---|---|
| [docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md) | the security standard - start here for any route work |
| [docs/permissions/ADDING_A_PERMISSION.md](docs/permissions/ADDING_A_PERMISSION.md) | where permission names come from and how one reaches each environment |
| [docs/socket/SOCKET_SERVICE.md](docs/socket/SOCKET_SERVICE.md) | live updates: how sockets work, making a page live, running them in production |
| [docs/queue/QUEUE_SERVICE.md](docs/queue/QUEUE_SERVICE.md) | background jobs: the queues, adding a job, the worker, database backups |
| [docs/db/README.md](docs/db/README.md) | the ER diagram: prefixes, enums, what lives in Redis, which page reads which table |
| [docs/setup/](docs/setup/) | setup from nothing: `LOCAL.md`, `SERVER_PM2.md` (in use now), `SERVER_DOCKER.md` |
| [README.md](README.md) | setup and scripts |
