# Qwiksoo Security Rules - read before writing or reviewing any route

**Who this is for:** any developer, and any AI assistant (Claude, Copilot, Cursor), adding or
changing code in `Qwiksoo-Backend`.

**How to use it:** find your case in [§1 Decision table](#1-decision-table---what-do-i-put-on-this-route),
copy the middleware chain, then run the [§10 pre-merge checklist](#10-pre-merge-checklist).

Every file path here is real. These rules were carried over from qwiksoo-Backend, along with the
mistakes they were written to prevent. Where qwiksoo had a known trap, this codebase was built
without it, and the section says so.

---

## 0. The five rules that matter most

1. **A new route is unprotected until you protect it.** There is no global auth middleware.
   `npm run check:route-guards` fails the build on an unguarded route. Do not work around it.
2. **There is no optional authentication.** A route is either guarded or deliberately public and
   listed with a reason. Do not add an `optionalAuthMiddleware`; `check:code-rules` refuses one.
3. **The server checks every permission.** The portal's checks only hide UI - §5.
4. **Only Qwiksoo staff sign in, and only under `/superAdmin`.** One user table, one secret, one
   middleware - §4.
5. **Never put a secret in code, a committed file, or a log line.** See §9.

---

## 1. Decision table - what do I put on this route?

| What the route does | Middleware chain, in this order |
|---|---|
| Reads or writes portal data (`/superAdmin/*`) | `router.use(platformAuthMiddleware)` at the top of the `-api.ts`, then `requireAdminPermission("…")` on the route |
| An endpoint more than one screen calls | `requireAnyAdminPermission([...])` with every screen's permission - §5 |
| A super admin action no portal permission fits (the seeder) | `platformAuthMiddleware`, then `requireSuperAdmin` |
| Takes params, query or a body | `validate({ params, query, body })` with zod schemas |
| Sign-in / OTP / password reset | the right limiter from §6 + `requireCaptcha`, and add it to `PUBLIC_ROUTES` |
| A public share link (e.g. a document by token) | no auth - an unguessable token (`crypto.randomBytes(32)`), and the handler returns only that one record |
| A provider webhook or OAuth callback | no auth - verify the provider's signature or the `state` parameter; add the prefix to `EXEMPT_PREFIXES` in `origin-validation.middleware.ts` with a comment |

Outside `/superAdmin` there is no guard, so a route there must be public and listed in
`PUBLIC_ROUTES` (today `GET /files/<key>` and `GET /app/version-check`).

**Order matters.** `requireAdminPermission`, `requireSuperAdmin` and every handler read the staff
member that only `platformAuthMiddleware` sets. If they run without it, `currentPlatformUser(req)`
throws and the request fails with a 500. That is deliberate: it fails closed. Put the guard first anyway.

---

## 2. Authentication

### Use this

```ts
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";

const router = Router();
router.use(platformAuthMiddleware);  // first line after Router(): every route below is guarded
router.get("/", requireAdminPermission("system.integrations.view"), async (req, res) => { ... });
```

`platformAuthMiddleware` (`src/middleware/platform-auth.middleware.ts`), on every request:

1. verifies the Bearer JWT: signature, `HS256` only, issuer `qwiksoo`, audience `qwiksoo:platform`, expiry;
2. loads the session (`admin_login_history`) by the token's `jti` and rejects it if it has ended;
3. loads the staff member and rejects deleted accounts (401) and accounts that are not `ACTIVE` (403);
4. sets `req.platformUser` from the database row (no password hash) and `req.platformSessionJti`.

The token carries only `sub` and `jti`, with no role or permissions. A role change, suspension or
logout therefore applies on the next request.

Read the staff member with `currentPlatformUser(req)` (`src/utils/request-context.ts`), never
`req.platformUser!`. It throws when the guard did not run, so a forgotten guard fails closed and loudly.

### Never do this

```ts
router.get("/x", handler);                       // ❌ anonymous - check:route-guards fails
router.get("/x", handler); router.use(platformAuthMiddleware);   // ❌ guard AFTER the route covers nothing
const user = jwt.decode(token);                  // ❌ not verified - check:code-rules fails
```

qwiksoo's `optionalAuthMiddleware` called `next()` with no token *and* when verification threw,
and replaced the database user with the raw token payload. There is no equivalent here.

---

## 3. Input and row scoping

Only Qwiksoo staff sign in, and they see every row, so no table carries a tenant id. The rules
below keep deleted rows deleted and caller-chosen ids honest.

### Scope every read and every write

```ts
// ❌ checks one row, writes another (or a row that changed in between)
const row = await prisma.admin_role.findUnique({ where: { id } });
if (!row || row.isDeleted) throw new NotFoundError();
await prisma.admin_role.update({ where: { id }, data });

// ✅ the write itself is scoped
await prisma.admin_role.update({ where: { id, isDeleted: false }, data });
```

Prisma accepts non-unique fields in the `where` of `update`/`delete`. When nothing matches,
Prisma throws `P2025` and the error handler answers **404**.

### Check relation ids from the request too

A `roleId` in the body is caller-chosen. Before using it, check that it exists and is not deleted:

```ts
const role = await prisma.admin_role.findFirst({ where: { id: roleId, isDeleted: false } });
if (!role) throw new ValidationError("Role not found", "roleId");
```

### The schema is the allow-list

`validate()` replaces `req.body` with zod's parsed output, and zod drops undeclared keys. So a body
carrying `isDeleted`, `isLocked` or `passwordHash` never reaches the handler, as long as no schema
declares them. Do not spread the raw request into Prisma (`data: { ...req.body }`).

### Not built yet - add before you need it

- **Customer or tenant logins.** Only staff sign in today. A second kind of login needs its own
  table, secret, token audience and middleware (never `platformAuthMiddleware`), and tenant
  scoping, designed **before** the first such route ships.
- **Team / org-unit scoping.** No hierarchy filter exists. If staff must see only their team's
  records, build one helper that fails *closed* on an unmapped table. qwiksoo's
  `applyScopeFilter` returned no filter (full view) for an unmapped table.

---

## 4. Platform staff - the only sign-in

| | |
|---|---|
| Who | Qwiksoo employees: the owner and the staff |
| Table | `admin_user` |
| Middleware | `platformAuthMiddleware` |
| Read with | `currentPlatformUser(req)` |
| Signing secret | `PLATFORM_JWT_SECRET` |
| Token audience | `qwiksoo:platform` |
| Session tables | `admin_login_history`, `admin_refresh_token` |
| Authorisation | `requireAdminPermission` (`admin-permissions.json`); the locked "Super admin" role holds all. `requireSuperAdmin` where no portal permission fits |
| Routes | `src/routes/api-webapp/superAdmin/**` only |

Platform handlers read every row on purpose. That is safe only because every route reaching them
is behind `platformAuthMiddleware`. If another kind of login is ever added, it must never reach
these handlers or be granted platform capability (§3).

`check:route-guards` fails if a route under `superAdmin/` is not behind `platformAuthMiddleware`,
or a file outside it uses `platformAuthMiddleware`.

---

## 5. Permissions (RBAC)

### Names come from one file

`src/db/seed-data/admin-permissions.json` is the only source, grouped by module. A name not in the
database **denies everyone** - so `check:permission-names` reads every `requireAdminPermission("…")`
and `requireAnyAdminPermission([...])` in `src/` and fails on an unknown or non-literal name. How
to add one: [ADDING_A_PERMISSION.md](../permissions/ADDING_A_PERMISSION.md).

### One decision function

`listAdminPermissions` (`src/middleware/platform-auth.middleware.ts`) is the only code that decides
a grant. Both the server checks (`requireAnyAdminPermission`) and what the portal reads
(`GET /superAdmin/auth/me` → `data.permissions`) go through it. qwiksoo had two functions with
different rules, so its menu showed items the server then refused. Do not add a second one.

Resolution, per permission:

1. inactive permission → **deny**
2. the person's role is the locked "Super admin" → grant
3. the role (not deleted) holds the permission → grant
4. otherwise → **deny**

The result is cached in Redis for 5 minutes (`admin-permissions:<adminUserId>`). Call
`forgetAdminPermissions()` after a role, its permissions or a person's role changes.

### Usage

```ts
router.get("/roles/:id", requireAdminPermission("team.roles.view"), ...);
router.get("/roles", requireAnyAdminPermission(["team.roles.view", "team.employees.view"]), ...);
```

### Do not gate shared endpoints by folder

An endpoint that fills a dropdown on several screens, gated with one screen's permission, gives
everyone else an empty dropdown and no error. Before adding `requireAdminPermission` to a read
endpoint, ask **which screens call it**. If more than one, use `requireAnyAdminPermission` listing
every one of them.

### Status codes

`403 PERMISSION_DENIED` for a missing permission, **never 401**: a 401 makes the portal refresh the
session or sign the user out. The frontend's own checks only hide UI and are never a security
boundary, so the server repeats every one of them.

---

## 6. Rate limiting and CAPTCHA

In `src/middleware/rate-limit.middleware.ts`:

| Limiter | Key | Limit | For |
|---|---|---|---|
| `authLimiter` | IP | 100 / 15 min | any credential endpoint |
| `loginLockoutLimiter` | email | 10 **failed** (401) / 15 min | sign-in - locks that email |
| `refreshLimiter` | IP | 300 / 15 min | `POST /superAdmin/auth/refresh-token` |
| `registrationLimiter` | IP | 10 / hour | sign-up |
| `otpVerifyLimiter` | email | 10 / 15 min | one-time-code checks |
| `publicFormLimiter` | IP | 20 / hour | unauthenticated forms |
| `platformAuthLimiter` | IP | 20 / 15 min | platform sign-in |
| `fileLimiter` | IP | 600 / min | public file links (`/files/<key>`) |
| `versionCheckLimiter` | IP | 300 / min | the apps' launch check (`/app/version-check`) |
| `testEmailLimiter` | IP | 20 / 15 min | test emails from the portal (integrations, email templates) |
| `healthCheckLimiter` | IP | 10 / 15 min | "Run checks now" and "Check now" (API health, Server health): each run calls the outside providers |

Any new endpoint that is unauthenticated, checks a credential, sends an email or SMS, or costs
money **needs a limiter**. Give a new limiter its own `name`.

The counters are in Redis (`rate-limit:<name>:<hash>`), shared by every API process and kept over a restart.
While Redis is down each process counts in its own memory.

To store or compare a client IP, use `sessionMeta(req).ip`, not `req.ip`: it removes the `::ffff:` prefix,
and without that an IP block never matches.

Limiters key on `req.ip`. That value is only the real client when `TRUST_PROXY` equals the number
of proxies in front of the app: `0` locally and `1` behind a single nginx. A higher value lets
clients set their own IP through `X-Forwarded-For` and walk past every limiter.

`requireCaptcha` (`src/middleware/captcha.middleware.ts`) verifies a Cloudflare Turnstile token
from `body.captchaToken`. It is off when `NODE_ENV=development`. Elsewhere, with no `TURNSTILE_SECRET_KEY` it **fails open** with a warning, unless
`CAPTCHA_ENFORCE=true`, which makes it refuse with 503. Set `CAPTCHA_ENFORCE=true` in every
deployed environment once the key is in. Until then the rate limiter is the only protection on
sign-in, and the server logs a warning at boot.

---

## 7. Sessions and tokens

| | |
|---|---|
| Access token | JWT, `sub` + `jti` only, `PLATFORM_ACCESS_TOKEN_TTL_SECONDS` (default 8 h). Sent as `Authorization: Bearer`. |
| Refresh token | 48 random bytes, opaque, in cookie `qw_admin_refresh`: `HttpOnly`, `Secure` outside development, `SameSite=Lax`, `Path=/superAdmin/auth`, `REFRESH_TOKEN_TTL_DAYS` (default 7). Only its SHA-256 is stored, in `admin_refresh_token`. |
| Session | one `admin_login_history` row; its `tokenId` is the `jti` of every access token of the session. |
| Refresh | `POST /superAdmin/auth/refresh-token` rotates: the old token is marked `rotatedAt`, a new one is issued. |
| Two tabs racing | the loser gets **409 `REFRESH_IN_PROGRESS`** inside a 15 s grace window. The portal retries once; the cookie jar already holds the new token. |
| Reuse | a rotated token presented after the grace window means two parties hold it: the **whole session** is ended. |
| Logout | `POST /superAdmin/auth/logout` sets `logoutTime` and revokes the session's refresh tokens. Every access token of that session is rejected on its next request. |
| Password change | ends the person's other sessions; a password reset ends all of them. |
| Suspension or removal | applies on the next request: `platformAuthMiddleware` and the refresh route both reject an account that is deleted or not `ACTIVE`. |

### Sockets

`check:route-guards` can't see sockets, so these rules are checked in review (`src/services/socket/`):

- **Signed in before connected.** `/admin` runs `loadPlatformSession`, the same check as `platformAuthMiddleware`, in `nsp.use`. Never accept first and authenticate with an event.
- **Staff and app users never share a namespace.** The app users' side gets its own namespace, token and check.
- **The server picks the rooms**, from the person's permissions. Never join a room the client names without checking access.
- **An event carries a topic or an id, never the data.** The page loads it from the API, which checks the permission again.
- **Ended means cut.** After a session ends or a role changes, call `recheckStaffSockets()` once it is committed. A check every minute catches expired tokens and lost messages.
- Limits: allowed `Origin` only, WebSocket only, 10 KB per message, 20 events per second, 20 tabs per person on each process. There is no limit per IP on new connections: set one in the load balancer.

`POST /superAdmin/auth/refresh-token` authenticates on the cookie alone, so CSRF matters there.
`validateRequestOrigin` (`src/middleware/origin-validation.middleware.ts`) refuses any
POST/PUT/PATCH/DELETE whose browser `Origin` is not in `CORS_ORIGINS`. CORS on its own is not a
CSRF control.

---

## 8. Where routes go, and the CI gates

### Layout

```
src/routes/index.ts                                         mounts each domain aggregator
src/routes/api-webapp/<domain>/<domain>.routing.ts          mounts the domain's features
src/routes/api-webapp/<domain>/<feature>/<feature>-api.ts   routes: guard, validate, call handler, respond
src/routes/api-webapp/<domain>/<feature>/<feature>-handler.ts  business logic + Prisma; no req / res
src/routes/api-app/<feature>/<feature>-api.ts + -handler.ts  the users' mobile app (/app); the same checks cover it
src/validations/<domain>/<feature>.validation.ts            zod schemas + inferred types
```

Routes are written as `router.<method>("path", ...)` in `-api.ts` files only. That is the form
`check:route-guards` can read, and it rejects `router.route(...)` and routes inside `.routing.ts`.
The guard lives in the `-api.ts` file itself, not in the aggregator, so a reviewer sees it next to
the route.

### Global middleware order (`src/app.ts`)

`requestId` → `requestMetrics` → `sanitizeErrorResponses` → `helmet` → `cors` → `validateRequestOrigin` →
`express.json` (1 MB) → `cookieParser` → `/health` → routes → 404 → `errorHandler`.

`check:error-sanitizer` fails if the sanitizer stops coming before the routes, or the error
handler stops coming after them.

### Gates - CI runs all of them; run them before you push

```bash
npm run check:all       # typecheck + route-guards + permission-names + code-rules + error-sanitizer
npm run check:audit     # high/critical advisories in production dependencies (needs network)
```

| Gate | Fails when |
|---|---|
| `typecheck` | any TypeScript error. **The baseline is zero.** (qwiksoo carried 128, all from a custom Prisma `output` path; this project uses the default.) |
| `check:route-guards` | a route has no guard, the guard comes after the route, the wrong guard is used, or a `PUBLIC_ROUTES` entry is stale |
| `check:permission-names` | a permission name is not seeded, not a literal, duplicated, or not `<module>.<resource>.<action>` |
| `check:code-rules` | `optionalAuth` · `jwt.decode` · `$queryRawUnsafe` / `$executeRawUnsafe` · `new PrismaClient()` outside `config/dbPrisma.ts` · `console.*` · Prisma in `-api.ts` · `req`/`res` in `-handler.ts` · `err.message` in a route · `try {` in a route |
| `check:error-sanitizer` | a 5xx can carry internals, a user-facing 4xx message is lost, or the registration order changed |
| `check:audit` | an unaccepted high/critical advisory, or a stale accepted one |

Each gate was verified by planting violations and confirming it fails on them. A new public
route goes in `PUBLIC_ROUTES` in `scripts/check-route-guards.ts`, with a reason a reviewer can check.

---

## 9. Secrets, errors and logging

- **No secret in code or in a committed file.** `.env` is git-ignored. `.env.example` has names
  and placeholders only. Config is read in exactly one place, `src/config/env.ts`, which validates
  it at boot and prints the names of bad variables, never their values.
- **Errors: throw, don't build.** Handlers throw the typed errors in `src/utils/api-errors.ts`.
  Express 5 forwards them to `errorHandler`, so routes need no try/catch.
  - `ApiError` → its status, code and message, so write the message for the user.
  - Prisma `P2025` → 404, `P2002` → 409 with a generic message (the constraint name is internal).
  - Anything else → 500 `Internal Server Error`. The detail goes to the log under the `requestId`
    the response carries.
  - `sanitizeErrorResponses` scrubs any 5xx body that bypasses the handler.
  - **Never put `error.message` in a response.** The sanitizer only rewrites 5xx, so a 4xx would
    leak Prisma internals. `check:code-rules` refuses `err.message` in routes.
- **Sign-in never reveals whether an account exists.** One message, `Invalid email or password`,
  for an unknown email and a wrong password. `verifyPassword` runs bcrypt against a dummy hash
  when the account is missing, so timing doesn't tell either. "Account inactive" is said only
  after a correct password.
  **Exception, by decision:** `POST /superAdmin/auth/forgot-password` answers 404 for an unknown or
  inactive email, so staff get a clear message. It does let someone test which emails are staff
  accounts; `platformAuthLimiter` (20 per IP per 15 minutes) is what slows that down.
- **Never return a password hash or token.** Handlers `select` explicit fields.
- **Logging:** use `logger` (`src/utils/logger.ts`), never `console` (`check:code-rules`). Any
  field whose key looks like a credential (`password`, `token`, `secret`, `authorization`,
  `cookie`, `apiKey`, `otp`) is written as `[REDACTED]`. That is a safety net, not permission:
  never log tokens, passwords, API keys, full request bodies or personal data (emails, phone
  numbers, names). Log ids.
- **Error log:** every `logger.error()` and crash is also saved to `sys_error_log`, which staff with
  `system.error_logs.view` can read. `error-details.ts` removes passwords, tokens, emails, phone numbers,
  query strings and Prisma's query data first. That is a safety net too: don't put them in a message.
- **Responses:** success is `{ success: true, message, data }`; failure is
  `{ success: false, code, message, requestId }`. Use `successResponse` (`src/utils/responseHandler.ts`).

---

## 10. Pre-merge checklist

The PR template (`.github/pull_request_template.md`) carries this list.

**Every route you added or changed**

- [ ] Has `platformAuthMiddleware` (every route under `/superAdmin`), or is in `PUBLIC_ROUTES` with a reason
- [ ] Scopes the `where` of every read **and every write** by `isDeleted: false` where the table has it
- [ ] Checks any relation id from the request exists and is not deleted
- [ ] Validates params, query and body with `validate({ ... })`
- [ ] Has a rate limiter if it is unauthenticated, checks a credential, sends a message or costs money
- [ ] Uses a permission name that is in `admin-permissions.json`, and `requireAnyAdminPermission` if several screens call it
- [ ] Returns explicit fields - never a password hash or token

**Before pushing**

- [ ] `npm run check:all` and `npm run check:audit` pass
- [ ] No secret, token or credential in the diff
- [ ] Tested with a staff account whose role lacks the permission: the route answers 403

---

## 11. If you are an AI assistant

- **Verify before you assert.** Read the route in full before calling it unprotected: the guard
  may be a `router.use` at the top of the file. A missing import is not proof of a leak.
- **A route-coverage count is not a vulnerability count.** Say which one you mean.
- **Do not change code during an audit.** Inspect, verify, document - unless asked to fix.
- **Never print a secret value**, even to prove one exists. Write
  `Sensitive credential detected in configuration. Value intentionally redacted.`
- **Do not weaken a gate to make it pass.** Fix the code. Add a `PUBLIC_ROUTES` or `ACCEPTED`
  entry only with a reason, and say so in your reply.
- **Do not touch git.** No branches, commits or pushes unless asked in that same message.
- **Check the diff after any scripted edit**: `git diff --stat` is the authority, and every changed
  line should trace to the request.

---

## 12. Known gaps

Not built yet. Each needs its own design before it ships:

| Gap | Risk until it is done |
|---|---|
| Two-step verification is optional | staff turn it on under Account > Security (TOTP, `two-factor.service.ts`; the secret is AES-256-GCM encrypted with `TWO_FACTOR_KEY`, and a code works once). Nothing forces it yet; require it for the Super admin role before production. |
| No sign-up or OTP flow outside the portal | password reset and invites are built for staff only (`superAdmin/auth`). The senders exist: `queueTemplateEmail` and `sendOtpSms` go through the integration in use, and only log in development when none is set up. A route that sends needs its own rate limit (§6). |
| One upload route so far | `PUT /superAdmin/account/avatar` shows the pattern: `uploadLimiter`, then `singleFile(field, maxBytes)` (multer `memoryStorage` with a size limit), then a service such as `avatar.service.ts`. `storage.service.ts` checks the type from the bytes (JPG, PNG, WebP, PDF only) and uses random UUID names. By decision there are no private files: anyone with its link can open a file. Never upload ID documents or anything else that must stay private. `GET /files/<key>` (IP rate limit) serves it, or redirects to a signed R2 link. |
| No rich text | sanitise HTML before storing it (qwiksoo: `sanitizeEditorHtml`). |
| No customer or tenant logins, no team scoping | see the end of §3. |
| Sessions slide forever while active | add an absolute session lifetime if policy needs one. |
| Prisma 6 CLI advisories accepted | two advisories in the CLI's config loader, accepted in `scripts/check-audit.ts`. Upgrading to Prisma 7 removes them. |

---

## Related

| Document | What it covers |
|---|---|
| [CLAUDE.md](../../CLAUDE.md) | the working rules for this repo |
| [ADDING_A_PERMISSION.md](../permissions/ADDING_A_PERMISSION.md) | where permission names come from and how one reaches each environment |
| `qwiksoo-Backend/docs/security/SECURITY_RULES.md` | the original these rules were derived from |
