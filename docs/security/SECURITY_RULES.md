# Qwiksoo Security Rules - read before writing or reviewing any route

**Who this is for:** any developer, and any AI assistant (Claude, Copilot, Cursor), adding or
changing code in `Qwiksoo-Backend`.

**How to use it:** find your case in [§1 Decision table](#1-decision-table---what-do-i-put-on-this-route),
copy the middleware chain, then run the [§10 pre-merge checklist](#10-pre-merge-checklist).

Every file path here is real. These rules were carried over from ZarklyX-Backend, along with the
mistakes they were written to prevent. Where ZarklyX had a known trap, this codebase was built
without it, and the section says so.

---

## 0. The five rules that matter most

1. **Never trust `companyId` from the request.** Take it from `currentUser(req).companyId`. If a
   route must accept one in the URL, add `validateCompanyAccess` and read `req.validatedCompanyId`.
2. **A new route is unprotected until you protect it.** There is no global auth middleware.
   `npm run check:route-guards` fails the build on an unguarded route. Do not work around it.
3. **There is no optional authentication.** A route is either guarded or deliberately public and
   listed with a reason. Do not add an `optionalAuthMiddleware`; `check:code-rules` refuses one.
4. **A company owner is not platform staff.** Two user tables, two secrets, two middlewares - §4.
5. **Never put a secret in code, a committed file, or a log line.** See §9.

---

## 1. Decision table - what do I put on this route?

| What the route does | Middleware chain, in this order |
|---|---|
| Reads or writes the signed-in company's data | `router.use(authMiddleware)` at the top of the `-api.ts`, then `requirePermission("…")` on the route |
| Same, and the request must carry a `companyId` | add `validateCompanyAccess` after `authMiddleware`; read `req.validatedCompanyId` |
| An endpoint more than one screen calls | `requireAnyPermission([...])` with every screen's permission - §5 |
| Takes params, query or a body | `validate({ params, query, body })` with zod schemas from `src/validations/` |
| Platform staff (`/superAdmin/*`) | `platformAuthMiddleware`, plus `requirePlatformRole("SUPER_ADMIN")` for anything destructive |
| Sign-in / OTP / sign-up / password reset | the right limiter from §6 + `requireCaptcha`, and add it to `PUBLIC_ROUTES` |
| A public share link (e.g. a document by token) | no auth - an unguessable token (`crypto.randomBytes(32)`), and the handler returns only that one record |
| A provider webhook or OAuth callback | no auth - verify the provider's signature or the `state` parameter; add the prefix to `EXEMPT_PREFIXES` in `origin-validation.middleware.ts` with a comment |

**Order matters.** `validateCompanyAccess`, `requirePermission` and every handler read the user
that only `authMiddleware` sets. If they run without it, `currentUser(req)` throws and the
request fails with a 500. That is deliberate: it fails closed. Put the guard first anyway.

---

## 2. Authentication

### Use this

```ts
import { authMiddleware } from "../../../../middleware/auth.middleware";

const router = Router();
router.use(authMiddleware);          // first line after Router(): every route below is guarded
router.get("/", requirePermission("team.users.view"), async (req, res) => { ... });
```

`authMiddleware` (`src/middleware/auth.middleware.ts`), on every request:

1. verifies the Bearer JWT: signature, `HS256` only, issuer `qwiksoo`, audience `qwiksoo:app`, expiry;
2. loads the session (`login_history`) by the token's `jti` and rejects it if it was logged out;
3. loads the user and company and rejects deleted users (401) and inactive users or companies (403);
4. sets `req.user` from the database row (no password hash) and `req.sessionJti`.

The token carries only `sub` and `jti`, with no role, permissions or company. A role change,
deactivation, company suspension or logout therefore applies on the next request.

Read the user with `currentUser(req)` (`src/utils/request-context.ts`), never `req.user!`. It
throws when the guard did not run, so a forgotten guard fails closed and loudly.

### Never do this

```ts
router.get("/x", handler);                       // ❌ anonymous - check:route-guards fails
router.get("/x", handler); router.use(authMiddleware);   // ❌ guard AFTER the route covers nothing
const user = jwt.decode(token);                  // ❌ not verified - check:code-rules fails
```

ZarklyX's `optionalAuthMiddleware` called `next()` with no token *and* when verification threw,
and replaced the database user with the raw token payload. There is no equivalent here.

---

## 3. Multi-tenant isolation - the most common bug class

Every cross-tenant leak in ZarklyX had the same shape: the handler used a `companyId` the caller
supplied instead of the one on the caller's session.

### The rule

```ts
// ✅ authoritative - from the database row authMiddleware loaded
const { companyId } = currentUser(req);

// ❌ attacker-controlled - check:code-rules fails the build on all of these
req.query.companyId    req.body.companyId    req.params.companyId
const { companyId } = req.body;
```

Handlers take `companyId` as their **first parameter** and the route passes `currentUser(req).companyId`.
See `src/routes/api-webapp/team/users/users-handler.ts`, the reference module.

### Scope every read and every write

```ts
// ❌ checks one row, writes another (or a row that changed in between)
const row = await prisma.thing.findUnique({ where: { id } });
if (row.companyId !== companyId) throw new NotFoundError();
await prisma.thing.update({ where: { id }, data });

// ✅ the write itself is scoped
await prisma.thing.update({ where: { id, companyId, isDeleted: false }, data });
```

Prisma accepts non-unique fields in the `where` of `update`/`delete`. When nothing matches,
Prisma throws `P2025` and the error handler answers **404**. That is also the answer for another
company's id, so ids cannot be probed.

### Check relation ids from the request too

A `roleId`, `projectId` or `assigneeId` in the body is caller-chosen. Before using it, look it up
**with the same `companyId`**:

```ts
const role = await prisma.role.findFirst({ where: { id: roleId, companyId, isDeleted: false } });
if (!role) throw new ValidationError("Role not found", "roleId");
```

### The schema is the allow-list

`validate()` replaces `req.body` with zod's parsed output, and zod drops undeclared keys. So a body
carrying `companyId`, `isOwner` or `passwordHash` never reaches the handler, as long as no schema
declares them. Do not spread the raw request into Prisma (`data: { ...req.body }`).

### When the URL must carry companyId

`validateCompanyAccess` (`src/middleware/company-access.middleware.ts`) compares
`params.companyId ?? query.companyId ?? body.companyId` with the caller's company, logs
`[SECURITY] cross-company access attempt` on a mismatch, answers 404, and sets
`req.validatedCompanyId`.

### Not built yet - add before you need it

- **Client / customer logins.** In ZarklyX a client account shares its agency's `companyId`, so
  every "does companyId match" check passes for it, and `blockClientAccess` is the only thing that
  separates clients from staff. If Qwiksoo ever gives a second kind of user a login into a
  company, add a `userType` and a `blockClientAccess` guard **before** the first such login ships.
- **Team / org-unit scoping.** No hierarchy filter exists. If users must see only their team's
  records, build one helper that fails *closed* on an unmapped table. ZarklyX's
  `applyScopeFilter` returned no filter (full view) for an unmapped table.

---

## 4. Platform staff - two separate systems, do not mix them

| | Company side | Platform side |
|---|---|---|
| Who | a customer's people | Qwiksoo employees |
| Table | `user` | `platform_user` |
| Middleware | `authMiddleware` | `platformAuthMiddleware` |
| Read with | `currentUser(req)` | `currentPlatformUser(req)` |
| Signing secret | `JWT_SECRET` | `PLATFORM_JWT_SECRET` |
| Token audience | `qwiksoo:app` | `qwiksoo:platform` |
| Session table | `login_history` | `platform_login_history` |
| Authorisation | `requirePermission` | `requirePlatformRole("SUPER_ADMIN" \| "SUPPORT")` |
| Routes | anywhere except `/superAdmin` | `src/routes/api-webapp/superAdmin/**` only |

`config/env.ts` refuses to boot if the two secrets are equal. A company owner's token fails
`platformAuthMiddleware` and the reverse; the end-to-end test covers both directions.

**Never grant platform capability from a company role**, the owner role included. Platform
handlers query across tenants on purpose (`companies-handler.ts`). That is safe only because
every route reaching them is behind `platformAuthMiddleware`, so never call them from a company route.

`check:route-guards` fails if a file under `superAdmin/` uses `authMiddleware`, or a file
outside it uses `platformAuthMiddleware`.

---

## 5. Permissions (RBAC)

### Names come from one file

`src/db/seed-data/permissions.json` is the only source. A name not in the database **denies
everyone** - so `check:permission-names` reads every `requirePermission("…")` and
`requireAnyPermission([...])` in `src/` and fails on an unknown or non-literal name. At runtime an
unknown name is also logged once as an error, so the failure is no longer silent. How to add one:
[ADDING_A_PERMISSION.md](../permissions/ADDING_A_PERMISSION.md).

### One decision function

`src/services/rbac/permission-check.service.ts` is the only code that decides a grant. Both the
server checks (`hasAnyPermission`) and what the portal reads (`GET /auth/me` →
`listGrantedPermissions`) go through it. ZarklyX had two functions with different rules, so its
menu showed items the server then refused. Do not add a second one.

Resolution order, per permission:

1. unknown or inactive name → **deny** (logged)
2. user `DENY` override, unexpired → **deny**, even for the owner role
3. user `ALLOW` override → grant
4. the user's role is `isOwner` → grant
5. the role has the permission → grant
6. otherwise → **deny**

A role counts only if it belongs to the user's own company.

### Usage

```ts
router.get("/", requirePermission("team.users.view"), ...);
router.get("/options", requireAnyPermission(["invoices.list.view", "quotes.list.view"]), ...);
```

### Do not gate shared endpoints by folder

An endpoint that fills a dropdown on several screens, gated with one screen's permission, gives
everyone else an empty dropdown and no error. Before adding `requirePermission` to a read
endpoint, ask **which screens call it**. If more than one, use `requireAnyPermission` listing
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
| `refreshLimiter` | IP | 300 / 15 min | `POST /auth/refresh-token` |
| `registrationLimiter` | IP | 10 / hour | sign-up |
| `otpVerifyLimiter` | email | 10 / 15 min | one-time-code checks |
| `publicFormLimiter` | IP | 20 / hour | unauthenticated forms |
| `platformAuthLimiter` | IP | 20 / 15 min | platform sign-in |

Any new endpoint that is unauthenticated, checks a credential, sends an email or SMS, or costs
money **needs a limiter**.

Limiters key on `req.ip`. That value is only the real client when `TRUST_PROXY` equals the number
of proxies in front of the app: `0` locally and `1` behind a single nginx. A higher value lets
clients set their own IP through `X-Forwarded-For` and walk past every limiter.

`requireCaptcha` (`src/middleware/captcha.middleware.ts`) verifies a Cloudflare Turnstile token
from `body.captchaToken`. With no `TURNSTILE_SECRET_KEY` it **fails open** with a warning, unless
`CAPTCHA_ENFORCE=true`, which makes it refuse with 503. Set `CAPTCHA_ENFORCE=true` in every
deployed environment once the key is in. Until then the rate limiter is the only protection on
sign-in, and the server logs a warning at boot.

---

## 7. Sessions and tokens

| | |
|---|---|
| Access token | JWT, `sub` + `jti` only, `ACCESS_TOKEN_TTL_SECONDS` (default 15 min). Sent as `Authorization: Bearer`. |
| Refresh token | 48 random bytes, opaque, in cookie `qw_refresh`: `HttpOnly`, `Secure` outside development, `SameSite=Lax`, `Path=/auth`. Only its SHA-256 is stored. |
| Session | one `login_history` row; its `tokenId` is the `jti` of every access token of the session. |
| Refresh | `POST /auth/refresh-token` rotates: the old token is marked `rotatedAt`, a new one is issued. |
| Two tabs racing | the loser gets **409 `REFRESH_IN_PROGRESS`** inside a 15 s grace window. The portal retries once; the cookie jar already holds the new token. |
| Reuse | a rotated token presented after the grace window means two parties hold it: the **whole session** is ended. |
| Logout | `POST /auth/logout` sets `logoutTime` and revokes the session's refresh tokens. Every access token of that session is rejected on its next request. |
| Removal | deleting a user ends all their sessions in the same transaction. |
| Platform | access token only (`PLATFORM_ACCESS_TOKEN_TTL_SECONDS`, default 8 h), no refresh token. |

`POST /auth/refresh-token` authenticates on the cookie alone, so CSRF matters there.
`validateRequestOrigin` (`src/middleware/origin-validation.middleware.ts`) refuses any
POST/PUT/PATCH/DELETE whose browser `Origin` is not in `CORS_ORIGINS`. CORS on its own is not a
CSRF control.

Rotating `JWT_SECRET`: set the old value as `JWT_SECRET_PREVIOUS` and the new one as `JWT_SECRET`.
Remove `JWT_SECRET_PREVIOUS` after one access-token lifetime.

---

## 8. Where routes go, and the CI gates

### Layout

```
src/routes/index.ts                                         mounts each domain aggregator
src/routes/api-webapp/<domain>/<domain>.routing.ts          mounts the domain's features
src/routes/api-webapp/<domain>/<feature>/<feature>-api.ts   routes: guard, validate, call handler, respond
src/routes/api-webapp/<domain>/<feature>/<feature>-handler.ts  business logic + Prisma; no req / res
src/validations/<domain>/<feature>.validation.ts            zod schemas + inferred types
```

Routes are written as `router.<method>("path", ...)` in `-api.ts` files only. That is the form
`check:route-guards` can read, and it rejects `router.route(...)` and routes inside `.routing.ts`.
The guard lives in the `-api.ts` file itself, not in the aggregator, so a reviewer sees it next to
the route.

### Global middleware order (`src/app.ts`)

`requestId` → `sanitizeErrorResponses` → `helmet` → `cors` → `validateRequestOrigin` →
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
| `typecheck` | any TypeScript error. **The baseline is zero.** (ZarklyX carried 128, all from a custom Prisma `output` path; this project uses the default.) |
| `check:route-guards` | a route has no guard, the guard comes after the route, the wrong guard is used, or a `PUBLIC_ROUTES` entry is stale |
| `check:permission-names` | a permission name is not seeded, not a literal, duplicated, or not `<module>.<resource>.<action>` |
| `check:code-rules` | `companyId` read from the request · `optionalAuth` · `jwt.decode` · `$queryRawUnsafe` / `$executeRawUnsafe` · `new PrismaClient()` outside `config/dbPrisma.ts` · `console.*` · Prisma in `-api.ts` · `req`/`res` in `-handler.ts` · `err.message` in a route · `try {` in a route |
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
- **Never return a password hash or token.** Handlers `select` explicit fields.
- **Logging:** use `logger` (`src/utils/logger.ts`), never `console` (`check:code-rules`). Any
  field whose key looks like a credential (`password`, `token`, `secret`, `authorization`,
  `cookie`, `apiKey`, `otp`) is written as `[REDACTED]`. That is a safety net, not permission:
  never log tokens, passwords, API keys, full request bodies or personal data (emails, phone
  numbers, names). Log ids.
- **Responses:** success is `{ success: true, message, data }`; failure is
  `{ success: false, code, message, requestId }`. Use `successResponse` (`src/utils/responseHandler.ts`).

---

## 10. Pre-merge checklist

The PR template (`.github/pull_request_template.md`) carries this list.

**Every route you added or changed**

- [ ] Has `authMiddleware` (or `platformAuthMiddleware` under `/superAdmin`), or is in `PUBLIC_ROUTES` with a reason
- [ ] Takes the tenant from `currentUser(req).companyId`, never from query/body/params
- [ ] Has `validateCompanyAccess` if the request must carry a `companyId`
- [ ] Scopes the `where` of every read **and every write** by `companyId` and `isDeleted: false`
- [ ] Checks any relation id from the request belongs to the same company
- [ ] Validates params, query and body with `validate({ ... })`
- [ ] Has a rate limiter if it is unauthenticated, checks a credential, sends a message or costs money
- [ ] Uses a permission name that is in `permissions.json`, and `requireAnyPermission` if several screens call it
- [ ] Returns explicit fields - never a password hash or token

**Before pushing**

- [ ] `npm run check:all` and `npm run check:audit` pass
- [ ] No secret, token or credential in the diff
- [ ] Tested with a **second company's account** that the change cannot see or change the first one's data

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
| Rate-limit counters are in process memory | with more than one instance each has its own budget, and a restart resets them. Move to Redis before scaling out. |
| No 2FA on platform sign-in | platform staff can read every tenant. Add TOTP before production. |
| No sign-up, password reset, OTP or email | the limiters for them exist; the flows don't. Each must follow §6 and §9. |
| No uploads | before the first one: size and type limits, storage outside the web root, and a content-type check that doesn't trust the extension. |
| No rich text | sanitise HTML before storing it (ZarklyX: `sanitizeEditorHtml`). |
| No client/customer logins, no team scoping | see the end of §3. |
| No subscription gating | if plans arrive, gate every router, or features keep working after a plan expires. |
| Sessions slide forever while active | add an absolute session lifetime if policy needs one. |
| Prisma 6 CLI advisories accepted | two advisories in the CLI's config loader, accepted in `scripts/check-audit.ts`. Upgrading to Prisma 7 removes them. |

---

## Related

| Document | What it covers |
|---|---|
| [CLAUDE.md](../../CLAUDE.md) | the working rules for this repo |
| [ADDING_A_PERMISSION.md](../permissions/ADDING_A_PERMISSION.md) | where permission names come from and how one reaches each environment |
| `ZarklyX-Backend/docs/security/SECURITY_RULES.md` | the original these rules were derived from |
