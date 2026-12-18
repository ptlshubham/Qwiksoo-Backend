# Database design

[qwiksoo.eraserdiagram](qwiksoo.eraserdiagram) is the ER diagram for every table behind the super
admin portal (Qwiksoo-Frontend-App). Open it with the Eraser VS Code extension, or paste everything
after the first line into an Eraser "Entity relationship diagram" block.

**Keep it in step with `prisma/schema.prisma`.** A change to a table, column, type, nullability,
enum or relation updates the diagram and this README in the same change (CLAUDE.md §4).

## Built vs planned

Built in `schema.prisma`: the 9 `admin_` tables, `sys_integration` and `content_email_template`. Every other table in the diagram is planned;
move it to this line when it is added to the schema.

Left out of the design for now: password reuse history, an editable security policy and an IP
allowlist. The sign-in limits below are fixed settings in the backend until a policy table exists.

## Scope

| In this diagram | Not yet |
|---|---|
| Everything the portal owns and edits: staff and security, categories and moderation reasons, payment/payout/tax settings, content, support, system | Mobile app data: app users, addresses, tasks, offers, orders, wallets, payments, payouts. They get their own `app_` / `market_` tables later. |

Until the mobile tables exist, these columns are plain ids with no relation:
`content_feedback.appUserId`, `support_ticket.appUserId`, `support_ticket.linkedTaskId`,
`support_ticket_message.authorAppUserId`, `sys_error_event.appUserId`.

## Prefixes

| Prefix | Colour | What |
|---|---|---|
| `admin_` | blue | portal staff: sign-in, roles and permissions, sessions, security, audit |
| `market_` | orange | categories and the reason lists admins pick from |
| `finance_` | yellow | payment method, payout and GST settings |
| `content_` | purple | blogs, CMS pages, FAQ, SEO, email templates, change log |
| `support_` | red | help desk, help center, contact messages, push notifications |
| `sys_` | gray | app versions, integrations, health, incidents, error logs, imports, email log |

Enums carry the prefix of their table. Single-row settings tables use `id int pk` = 1.

## Not stored in the database

| Data | Where it comes from |
|---|---|
| OTP codes, invite and reset tokens, 2FA challenge, attempt counters, live blocks | Redis with TTL (below) |
| Monitoring (CPU, memory, requests, latency, queue depth) | live from the servers and pm2, cached in Redis |
| Latest endpoint checks on API health | Redis, written by the health-check worker |
| Migrations page | Prisma's own `_prisma_migrations` table |
| Dashboard and analytics | computed from the tables, cached in Redis |
| Counts such as role member count, category open tasks, template sends in 30 days | computed on read |
| Integration form fields (labels, kinds, patterns) | backend code; only values and secrets are stored |

## Super admin sign-in: OTP, attempts, blocks and rate limits

Redis holds everything short-lived. The database keeps the history, so the portal can list
attempts and blocks and an admin can unblock.

| What | Where |
|---|---|
| OTP code (hash only), invite token, reset token, 2FA challenge | Redis, with TTL - no table |
| Live attempt counter and live block | Redis, with TTL |
| Every attempt, with its counter value (`attemptNo`) | `admin_login_attempt` |
| Every block, and who lifted it | `admin_block_list` |
| Rate limits (requests per window) | Redis counters in `rate-limit.middleware.ts`; a 429 is not written to the database |

Redis keys (the service adds the `qwiksoo:` prefix; see docs/redis/REDIS_SERVICE.md):

| Key | Value | TTL |
|---|---|---|
| `admin-otp:reset:<adminUserId>` | `{ codeHash }` | OTP expiry setting |
| `admin-otp:reset-token:<adminUserId>` | `{ tokenHash }` | 10 minutes |
| `admin-otp:reset-cooldown:<email>` | `1` - blocks a resend for 30 s | 30 seconds |
| `admin-otp:reset-sent:<email>` | count of codes asked for, max 5 | 1 hour |
| `admin-invite:<adminUserId>` | `{ tokenHash }` (a new invite replaces the old one) | 7 days |
| `admin-2fa:challenge:<challengeId>` | `adminUserId` (password passed, waiting for the code) | 5 minutes |
| `admin-2fa:setup:<adminUserId>` | `{ secret }`, encrypted, until the first code proves the app has it | 10 minutes |
| `admin-2fa:used:<adminUserId>:<step>` | `1` - a code works only once | 2 minutes (7 in development, which accepts more clock drift) |
| `admin-attempts:<attemptType>:<subject>` | counter, via `increment` | lockout window setting |
| `admin-permissions:<adminUserId>` | permission names | 5 minutes |
| `file-url:<bucketTag>:<fileKey>` | signed link that `/files/<fileKey>` redirects to (`bucketTag` = hash of account, bucket and access key) | 23 hours; the link lasts 24 |
| `integrations:active` | the integration in use per service (`email`, `sms`, ...), with its settings | none; rewritten on every write and at start, reloaded from the database if missing |
| `email-templates:active` | subject, preheader and body of every active email template, by name | none; rewritten on every write and at start, reloaded from the database if missing |

Checking any code (password, OTP or 2FA):

Tokens are `<adminUserId>.<random>`: the id finds the key, the random part is checked against
the stored hash. Live blocks are read from `admin_block_list` (unlifted, not expired), so a Redis
restart never lifts a block and manual blocks can have no end time.

1. If an active `admin_block_list` row exists for the user, email or IP, refuse with 429
   code. Sign-in never reveals whether an account exists.
2. Increment `admin-attempts:*` and check the code.
3. Write an `admin_login_attempt` row with `attemptNo` = the counter value.
4. On a wrong code that reaches the attempt limit setting: insert
   an `admin_block_list` row, and set `causedBlock = true` on the attempt row.
5. On success: delete the counter and the one-time key.

Unblocking from the portal sets `unblockedAt` and `unblockedById`. If Redis is down, `get`
returns `null`, so every OTP and token check fails closed.

Code: `src/routes/api-webapp/superAdmin/auth/platform-auth-handler.ts`.

## Design decisions

1. **One `admin_user` table for the owner and the staff.** The owner is seeded with the locked
   "Super admin" role (`isLocked`, every permission, can't be edited or deleted). Staff are invited
   and get a role with only the permissions it holds.
2. **Roles and permissions are tables.** The old `platform_role` enum (`SUPER_ADMIN | SUPPORT`)
   goes; `requirePlatformRole(...)` becomes `requireAdminPermission("...")`. Permission names are
   `<module>.<resource>.<action>`, seeded from `src/db/seed-data/admin-permissions.json`, which
   mirrors the frontend's `PERMISSION_GROUPS` (64 names).
3. **Admin sessions get refresh tokens** (`admin_refresh_token`, hash only, rotation, reuse
   detection), so the portal stays signed in across a reload.
4. **`isActive` becomes `status`** (`INVITED`, `ACTIVE`, `SUSPENDED`). `passwordHash` is null until
   an invited person accepts. No failed-login columns on `admin_user`: the counter and lock live
   in Redis.
5. **`admin_audit_log` snapshots the actor's name and role**, so the log stays readable after a
   person is removed. Every write in every module adds a row; "Recent activity" reads it by `actorId`.
6. **Lists the frontend hard-codes become tables**, so admins can change them without a release:
   `market_reason` (reject, withdraw and cancel reasons), `content_blog_category`,
   `content_faq_group`, `support_ticket_category`, `support_deep_link_screen`.
7. **CMS pages keep every version** in `content_cms_page_version`; `content_cms_page.body` is the
   current one.
8. **Errors are grouped by `fingerprint`** (hash of source, type and location). `sys_error_group`
   holds the counts and status; `sys_error_event` holds each occurrence, for the 14-day trend.
9. **`prisma db push`, migrations only for data.** Every environment creates and updates its tables
   with `npm run prisma:push`. A change that would delete data gets a SQL script in `prisma/sql/`
   first (CLAUDE.md §7).
10. **Integrations: fixed parts in code, saved values in JSON.** The services, providers, form fields
   and each provider's check are a catalog in `src/services/integrations/integration.service.ts`.
   `sys_integration` holds one row per connection (a provider can have many, e.g. a clone), every value
   in `settings` (`{ values, secrets: { field: { value, updatedAt } } }`). Secrets are plain for now; the
   API returns only set / `last4` / `updatedAt`, and Reveal is audited. Saving, switching on and Check
   call the provider. The one in use per service is on, `CONNECTED` and has the latest `activatedAt`
   (set when it is saved or switched on and its check passes). It is kept in Redis
   (`integrations:active`, no TTL, rewritten on every write); app code reads `getActiveIntegration(service)`.
11. **Email templates: names in code, content in the database.** `EMAIL_TEMPLATES` in
   `src/services/mail/email-template.service.ts` registers every email by its unique name, with its
   group, when it is sent and its variables. It holds no content. `content_email_template` has one row
   per name, only once an admin creates it; no row is "not created". `useLayout` puts the body inside
   the shared header and footer; off, the body is the whole email (custom layout). Saving checks the content against
   the registry (unknown or missing required `{{variables}}`, scripts). Active templates are kept in
   Redis (`email-templates:active`, no TTL). App code sends with `sendTemplateEmail(name, to, vars)`;
   a template that isn't active is logged in development and a 503 elsewhere.
12. `admin_user.twoFactorSecret` is stored encrypted and never returned.

## Enums

| Enum | Values |
|---|---|
| `admin_user_status` | `INVITED`, `ACTIVE`, `SUSPENDED` |
| `admin_department` | `LEADERSHIP`, `OPERATIONS`, `SUPPORT`, `CONTENT`, `FINANCE`, `ENGINEERING` |
| `admin_permission_action` | `VIEW`, `CREATE_UPDATE`, `DELETE` |
| `admin_session_end` | `LOGOUT`, `REVOKED`, `TIMEOUT`, `PASSWORD_CHANGED`, `REUSE_DETECTED` |
| `admin_attempt_type` | `PASSWORD`, `OTP_PASSWORD_RESET`, `TWO_FACTOR`, `INVITE_ACCEPT` |
| `admin_block_subject` | `USER`, `EMAIL`, `IP` |
| `admin_block_reason` | `PASSWORD_ATTEMPTS`, `OTP_ATTEMPTS`, `TWO_FACTOR_ATTEMPTS`, `MANUAL` |
| `admin_audit_category` | `SIGN_IN`, `SETTINGS`, `USERS`, `ACCESS`, `EXPORT` |
| `market_place_type` | `ROUTE`, `ADDRESS`, `ONLINE` |
| `market_reason_type` | `TASK_REJECT`, `TASK_CANCEL`, `OFFER_WITHDRAW`, `ORDER_CANCEL` |
| `finance_payout_schedule` | `DAILY`, `WEEKLY` |
| `content_publish_status` | `DRAFT`, `SCHEDULED`, `PUBLISHED` |
| `content_cover_tone` | `PURPLE`, `ORANGE`, `GREEN`, `BLUE`, `WARM` |
| `content_cms_audience` | `WEBSITE`, `APPS`, `BOTH` |
| `content_page_status` | `DRAFT`, `PUBLISHED` |
| `content_feedback_target` | `FAQ`, `HELP_ARTICLE` |
| `content_template_status` | `ACTIVE`, `DRAFT` |
| `content_release_platform` | `WEB`, `ANDROID`, `IOS`, `ADMIN` |
| `content_change_kind` | `NEW`, `IMPROVED`, `FIXED` |
| `support_ticket_channel` | `APP`, `EMAIL`, `WEBSITE` |
| `support_ticket_status` | `OPEN`, `PENDING`, `RESOLVED`, `CLOSED` |
| `support_ticket_priority` | `URGENT`, `HIGH`, `NORMAL`, `LOW` |
| `support_message_kind` | `CUSTOMER`, `AGENT`, `NOTE` |
| `support_article_audience` | `EVERYONE`, `POSTERS`, `TASKERS` |
| `support_contact_topic` | `GENERAL`, `PARTNERSHIP`, `PRESS`, `SUPPORT`, `CAREERS` |
| `support_contact_status` | `NEW`, `REPLIED`, `ARCHIVED` |
| `support_push_audience` | `ALL`, `POSTERS`, `TASKERS`, `CITY` |
| `support_push_status` | `SCHEDULED`, `SENT`, `FAILED`, `CANCELLED` |
| `sys_app_platform` | `ANDROID`, `IOS` |
| `sys_update_type` | `OPTIONAL`, `RECOMMENDED`, `REQUIRED` |
| `sys_release_status` | `LIVE`, `ROLLING_OUT`, `PAUSED`, `DEPRECATED` |
| `sys_integration_status` | `CONNECTED`, `NOT_CONNECTED`, `ERROR` |
| `sys_integration_mode` | `TEST`, `LIVE` |
| `sys_service_state` | `OPERATIONAL`, `DEGRADED`, `DOWN` |
| `sys_incident_impact` | `MINOR`, `MAJOR` |
| `sys_incident_state` | `INVESTIGATING`, `MONITORING`, `RESOLVED` |
| `sys_error_level` | `FATAL`, `ERROR`, `WARNING` |
| `sys_error_source` | `API`, `WEB`, `ANDROID`, `IOS` |
| `sys_error_status` | `UNRESOLVED`, `RESOLVED`, `IGNORED` |
| `sys_import_kind` | `USERS`, `CATEGORIES`, `ADDRESSES` |
| `sys_import_status` | `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED` |
| `sys_email_status` | `SENT`, `FAILED` |

## Which portal page reads which tables

| Page | Tables |
|---|---|
| Login, forgot password, accept invite | `admin_user`, `admin_login_history`, `admin_refresh_token`, `admin_login_attempt`, `admin_block_list` + Redis |
| Account: profile, settings, change password, sessions, activity | `admin_user`, `admin_login_history`, `admin_audit_log` |
| Account: GST and taxes | `finance_tax_setting` |
| Team: employees, roles and permissions | `admin_user`, `admin_role`, `admin_permission`, `admin_role_permission` |
| Marketplace: categories | `market_category_group`, `market_category` |
| Marketplace: reject, withdraw and cancel sheets | `market_reason` |
| Finance: payment methods and payouts settings | `finance_payment_method`, `finance_payout_setting`, `sys_integration` (gateway) |
| Content: blogs | `content_blog_category`, `content_blog_post` |
| Content: CMS pages | `content_cms_page`, `content_cms_page_version` |
| Content: FAQ | `content_faq_group`, `content_faq`, `content_feedback` |
| Content: SEO | `content_seo_setting`, `content_seo_page` |
| Content: email templates | `content_email_template`, `sys_email_log` |
| Content: change log | `content_release`, `content_release_change` |
| Support: help desk | `support_ticket_category`, `support_ticket`, `support_ticket_message`, `support_ticket_attachment`, `support_canned_reply` |
| Support: help center | `support_help_category`, `support_help_article`, `content_feedback` |
| Support: contact messages | `support_contact_message`, `support_contact_reply` |
| Support: notification center | `support_push_notification`, `support_deep_link_screen` |
| System: app versions | `sys_app_platform_setting`, `sys_app_release` |
| System: integrations | `sys_integration`, plus the catalog in code (cached in Redis) |
| System: API health | `sys_service`, `sys_service_day`, `sys_incident` + Redis |
| System: error logs | `sys_error_group`, `sys_error_event` |
| System: migrations and imports | `_prisma_migrations`, `sys_import_job` |
| System: security | `admin_audit_log`, `admin_login_history`, `admin_login_attempt`, `admin_block_list`. Password policy and IP allowlist: no table yet |
| Sidebar and page access | `GET /superAdmin/auth/me` -> `data.permissions` |

Waiting for the mobile tables: Dashboard, Analytics, Marketplace offers / orders / pending and
rejected tasks, Customers users and addresses, Finance payout history, and the requester and
linked task on help desk tickets.
