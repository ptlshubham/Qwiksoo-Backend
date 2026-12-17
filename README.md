# Qwiksoo-Backend

Qwiksoo application server: Node 22, TypeScript, Express 5, Prisma 6 + PostgreSQL.

Multi-tenant: every customer is a `company`, and every tenant query is scoped by the signed-in
user's `companyId`. Qwiksoo staff use a separate, platform-side login under `/superAdmin`.

**Before writing any route, read [CLAUDE.md](CLAUDE.md) and
[docs/security/SECURITY_RULES.md](docs/security/SECURITY_RULES.md).**

## Setup

```bash
npm install                      # also runs `prisma generate`
cp .env.example .env             # then fill it in - see below
npm run prisma:deploy            # create the tables
npm run db:seed                  # permissions (+ optional platform admin / demo company)
npm run dev                      # http://localhost:4000/health
```

In `.env`:

- `DATABASE_URL` - an empty PostgreSQL database.
- `JWT_SECRET` and `PLATFORM_JWT_SECRET` - two **different** values, 32+ characters each:
  `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
- `CORS_ORIGINS` - the portal's origin(s). Required in production.
- For a first login, set the `SEED_*` values before `npm run db:seed`.

The server refuses to start, and names the problem, if any required value is missing or weak.

## Scripts

| Script | Does |
|---|---|
| `npm run dev` | run with reload (ts-node) |
| `npm run build` / `npm start` | compile to `dist/` / run the compiled server |
| `npm run check:all` | type check + every security gate. CI runs this. |
| `npm run check:audit` | dependency advisories (needs network). CI runs this. |
| `npm run prisma:migrate -- --name <what>` | create a migration after changing `prisma/schema.prisma` |
| `npm run prisma:deploy` | apply migrations (staging / production) |
| `npm run db:seed` | upsert permissions; optional first platform admin and demo company |

## API so far

| Route | Who |
|---|---|
| `GET /health` | public |
| `POST /auth/login` · `POST /auth/refresh-token` | public (rate-limited, captcha) |
| `POST /auth/logout` · `GET /auth/me` | signed-in user |
| `GET/POST /team/users` · `GET/PATCH/DELETE /team/users/:id` | signed-in user + `team.users.*` permission |
| `POST /superAdmin/auth/login` | public (rate-limited, captcha) |
| `POST /superAdmin/auth/logout` · `GET /superAdmin/auth/me` | platform staff |
| `GET /superAdmin/companies` · `PATCH /superAdmin/companies/:id/status` | platform staff (status: `SUPER_ADMIN`) |

`/team/users` is the **reference module**: copy its shape for new features.

## Layout

```
prisma/                schema + migrations
scripts/               CI gates (check-*.ts)
src/
  app.ts               global middleware, fixed order
  server.ts            boot + graceful shutdown
  config/              env (validated), Prisma client
  middleware/          auth, platform auth, permissions, validation, rate limits, captcha, CSRF origin, errors
  services/            auth (tokens, sessions, passwords), platform auth, rbac
  routes/              index.ts -> api-webapp/<domain>/<domain>.routing.ts -> <feature>/<feature>-api.ts + -handler.ts
  validations/         zod schemas
  db/                  seed + permissions.json
  types/ utils/        request types, logger, errors, responses
docs/                  security rules, adding a permission
```
