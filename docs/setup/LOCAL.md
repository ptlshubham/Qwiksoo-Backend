# Local setup

Run the whole project on your own computer, from nothing. Written for Windows; macOS and Linux
differ only in how you install the programs.

For a live server see [SERVER_PM2.md](SERVER_PM2.md) or [SERVER_DOCKER.md](SERVER_DOCKER.md).

## What runs where

| Part | Address | Started by |
|---|---|---|
| API | `http://localhost:4000` | `npm run dev` in `Qwiksoo-Backend` |
| Sockets (live updates) | port 4001 | the same command, in the same process |
| Background jobs (emails, clean-ups) | no port | the same command, in the same process |
| Admin portal | `http://localhost:4200` | `npm start` in `Qwiksoo-Frontend-App` |
| PostgreSQL | port 5432 | Windows service |
| Valkey (cache) | port 6379 | Docker |

## 1. Install these

| Program | Version | Check it |
|---|---|---|
| [Git](https://git-scm.com) | any recent | `git --version` |
| [Node.js](https://nodejs.org) | 22 (22.13 or newer), the same as CI | `node -v` |
| [PostgreSQL](https://www.postgresql.org/download/) | 16 or newer | `psql --version` |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/) | any recent, only for Valkey | `docker --version` |

Remember the `postgres` password you choose while installing PostgreSQL. If `psql` is not found, add
`C:\Program Files\PostgreSQL\<version>\bin` to your PATH and open a new terminal.

## 2. Get the code

```bash
git clone https://github.com/ptlshubham/Qwiksoo-Backend.git
git clone https://github.com/ptlshubham/Qwiksoo-Frontend-App.git
```

## 3. Start Valkey and create the database

```bash
docker run -d --name qwiksoo-valkey --restart unless-stopped -p 127.0.0.1:6379:6379 valkey/valkey:9
psql -U postgres -c "CREATE DATABASE qwiksoo"
```

If port 6379 is already in use, you have a Valkey or Redis running. Use that one, if it is version 7 or newer.

## 4. Backend

```bash
cd Qwiksoo-Backend
npm install
```

Copy `.env.example` to `.env` and set these two. Everything else can stay as it is.

| Variable | Value |
|---|---|
| `DATABASE_URL` | `postgresql://postgres:YOUR_PASSWORD@localhost:5432/qwiksoo` |
| `PLATFORM_JWT_SECRET` | run `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` and paste the result |

A special character in the password must be encoded in the URL: `@` is `%40`, `#` is `%23`.
Set `TWO_FACTOR_KEY` the same way if you want to test two-step sign-in.

```bash
npm run prisma:push     # creates the tables
npm run db:admin        # creates the super admin and prints the sign-in
npm run dev             # API on 4000, sockets on 4001
```

Open `http://localhost:4000/health`. It answers `"success":true`.

## 5. Admin portal

In a second terminal:

```bash
cd Qwiksoo-Frontend-App
npm install
npm start
```

Open `http://localhost:4200`, sign in with the account `db:admin` printed, and press **Run seeder** on
the dashboard. It adds sample roles, staff and email templates.

Integrations (email, SMS, payments) are seeded from
`src/db/seed-data/integrations/development.json`. It holds credentials, so it is not in git. Ask a
teammate for it. Without it the seeder skips integrations and everything else works.

## 6. Check that it works

- [ ] You can sign in
- [ ] **System > Monitoring > Live connections** says "This tab: Connected"
- [ ] **System > Monitoring > Queues** lists email, maintenance and backup, none with "No worker"
- [ ] **System > API health** shows the database and Valkey as working

"Workers" says the API is not running under pm2. That is normal here.

## Every day

Start Docker Desktop, then `npm run dev` in the backend and `npm start` in the portal.

| After `git pull`, if this changed | Run |
|---|---|
| `package.json` | `npm install` |
| `prisma/schema.prisma` | `npm run prisma:push` |
| `.env.example` | copy the new variables to your `.env` |
| `proxy.conf.json` in the portal | stop and start the portal |

## The mobile app

It still runs on mock data and does not need the backend. Its own README explains how to start it.

## Problems

| You see | Do this |
|---|---|
| `EPERM ... query_engine-windows.dll.node` during `npm install` or `prisma:push` | stop `npm run dev` first; it is using that file |
| `Invalid environment configuration` | the message names the variable to fix in `.env` |
| `[redis] connection error` | start Docker Desktop, then `docker start qwiksoo-valkey` |
| "Too many attempts" while you test | wait, or clear the counters: `docker exec qwiksoo-valkey sh -c "valkey-cli --scan --pattern 'qwiksoo:rate-limit:*' \| xargs -r valkey-cli del"` |
| `P1000` or `P1001` from Prisma | wrong password in `DATABASE_URL`, or PostgreSQL is not running |
| `EADDRINUSE` on 4000 or 4001 | the API is already running in another terminal |
| "This tab: Reconnecting" | restart the portal (`Ctrl+C`, `npm start`), then refresh the page |
