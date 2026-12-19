# Qwiksoo-Backend

Qwiksoo application server: Node 22, TypeScript, Express 5, Prisma 6 + PostgreSQL.

The API behind the Qwiksoo admin portal. Only Qwiksoo staff sign in, through the platform login
under `/superAdmin`.

**Before writing any route, read [CLAUDE.md](CLAUDE.md) and
[docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md).**

## Setup

The short version. From nothing, step by step: [your computer](docs/setup/LOCAL.md) ·
[live server with pm2](docs/setup/SERVER_PM2.md) · [live server with Docker](docs/setup/SERVER_DOCKER.md).

```bash
npm install                      # also runs `prisma generate`
cp .env.example .env             # then fill it in - see below
npm run prisma:push              # create the tables from prisma/schema.prisma
npm run db:admin                 # super admin only; prints its id, email and (dev) password
npm run dev                      # http://localhost:4000/health
```

In `.env`:

- `DATABASE_URL` - an empty PostgreSQL database.
- `PLATFORM_JWT_SECRET` - 32+ characters:
  `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
- `CORS_ORIGINS` - the portal's origin(s). Required in production.
- For a first login, set the `SEED_*` values before `npm run db:admin` (development falls back to
  `admin@gmail.com` / `Admin@123`). Sign in, then run the seeder from the portal
  ("Run seeder" on the dashboard, super admin only: `POST /superAdmin/seed`) or with `npm run db:seed`.

The server refuses to start, and names the problem, if any required value is missing or weak.

## Scripts

| Script | Does |
|---|---|
| `npm run dev` | run with reload (ts-node) |
| `npm run build` / `npm start` | compile to `dist/` / run the compiled server |
| `npm run dev:socket` / `npm run start:socket` | the socket server as its own process (in development `npm run dev` already runs it, on :4001) |
| `npm run dev:worker` / `npm run start:worker` | the background jobs as their own process (in development `npm run dev` already runs them) |
| `npm run check:all` | type check + every security gate. CI runs this. |
| `npm run check:audit` | dependency advisories (needs network). CI runs this. |
| `npm run prisma:push` | create or update the tables to match `prisma/schema.prisma` (every environment) |
| `npm run db:admin` | admin permissions, the Super admin role and one super admin; prints the sign-in |
| `npm run db:seed` | everything: the above, integrations, email templates, dev data |
| `npm run db:backup -- now` / `list` / `get <name>` | make, list or open an encrypted database backup ([QUEUE_SERVICE.md](docs/queue/QUEUE_SERVICE.md)) |

## API so far

| Route | Who |
|---|---|
| `GET /health` | public |
| `GET /files/<key>` | public (rate-limited) |
| `GET /app/version-check` | public (rate-limited); the users' app calls it at launch |
| `POST /superAdmin/auth/login` · `login/two-factor` · `POST /superAdmin/auth/refresh-token` | public (rate-limited; login has captcha) |
| `POST /superAdmin/auth/forgot-password` · `verify-reset-code` · `reset-password` · `accept-invite` | public (rate-limited) |
| `POST /superAdmin/auth/logout` · `GET /superAdmin/auth/me` · sessions · change password | platform staff |
| `/superAdmin/team` · `/superAdmin/security` · `/superAdmin/integrations` · `/superAdmin/email-templates` · `/superAdmin/migrations` · `/superAdmin/app-versions` | platform staff + an admin permission |
| `/superAdmin/account` (profile, photo, notifications, two-step, own login history and activity) | platform staff, own account only |
| `/superAdmin/monitoring` · `/superAdmin/server-health` · `/superAdmin/health` · `/superAdmin/error-logs` | platform staff + an admin permission |
| `POST /superAdmin/seed` | super admin only (the dashboard's "Run seeder") |

`/superAdmin/integrations` is the **reference area**: copy its shape for new features.

## Layout

```
prisma/                schema.prisma (no migration files: `prisma db push`; data-keeping changes are functions in superAdmin/migrations)
scripts/               CI gates (check-*.ts)
src/
  app.ts               global middleware, fixed order
  server.ts            boot + graceful shutdown
  worker.ts            background jobs, their own process outside development
  config/              env (validated), Prisma client
  middleware/          platform auth + permissions, validation, rate limits, captcha, CSRF origin, errors
  services/            auth (tokens, passwords), platform auth, integrations, mail, sms, storage, redis
  routes/              index.ts -> api-webapp/<domain>/<domain>.routing.ts -> <feature>/<feature>-api.ts + -handler.ts
                       (api-webapp = the website and admin portal; api-app = the users' mobile app, under /app)
  validations/         zod schemas
  db/                  seed + seed-data (admin-permissions.json, integrations, email templates)
  types/ utils/        request types, logger, errors, responses
docs/                  security rules, adding a permission
```
