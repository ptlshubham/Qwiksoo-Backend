# Background jobs

Slow work runs in a separate process, the worker, so the API answers at once. Read this before
adding a job or a queue.

```
API  ->  addJob()  ->  Valkey (BullMQ)  ->  worker (src/worker.ts)  ->  mail server, R2, database
```

## The queues

| Queue | Jobs | When | Tries |
|---|---|---|---|
| `email` | invites and password reset codes, 5 at a time | when the API adds one | 8, over about 20 minutes |
| `maintenance` | `clean-monitoring`, `clean-error-logs`, `clean-health-history` | every hour at :17, then 03:30 and 03:40 | 3 |
| `backup` | `database-backup` | 02:15 | 3, ten minutes apart |

Times are in India (`Asia/Kolkata`), whatever the server's own time zone is. A timed job that was missed
because no worker was running runs as soon as one starts.

## Where things are

| File in `src/` | What it holds |
|---|---|
| `worker.ts` | the process: `npm run start:worker` |
| `services/queue/queue.service.ts` | queue names, retries, `addJob()`, and what Monitoring shows |
| `services/queue/worker.service.ts` | what each queue does, how many at a time, and its timed jobs |
| `services/mail/email-queue.service.ts` | `queueTemplateEmail()` and the job that sends it |
| `services/backup/backup.service.ts` | the database backup |

## Send an email

```ts
await queueTemplateEmail("admin-invite", person.email, { name, invite_link, days }, { validForSeconds: 604_800 });
```

- `urgent: true` for a code someone is waiting for. It goes before the other emails.
- `validForSeconds` when the email holds a code or link. It is not sent any more once that has expired.
- It throws at once when the template is missing or no email integration is in use. A problem with the mail
  server comes later: the job is tried again, then shows as failed on the Jobs page and in Error logs.
- The address and the variables are encrypted in Valkey with `TWO_FACTOR_KEY`.

## Add a job or a queue

- **A timed clean-up:** one function in `CLEAN_UPS` and one line in its `schedule`, in `worker.service.ts`.
- **A queue:** its name in `QUEUE_NAMES` and its retries in `RETRIES` (`queue.service.ts`), then its work in
  `WORK` (`worker.service.ts`). Monitoring shows it by itself.

Rules:

1. **A job can run twice**, when the process dies after the work and before it is marked as done. Doing it again
   must be harmless. For money, check the saved state first.
2. Put ids in a job, not data. Encrypt anything secret with `encryptSecret`.
3. Throw to try again. Throw `UnrecoverableError` when another try can't help.
4. Work that must notice that Valkey is down can't be a job. That is why the health checks are a timer
   (`src/cron/health-checks.cron.ts`) in both the API and the worker.

## Running it

| | Development | Staging, production |
|---|---|---|
| Worker | inside `npm run dev` | its own process: `npm run start:worker` |
| `WORKER_IN_API` | on by default | off by default |

- One worker is enough to start. Add another when jobs wait longer than about 30 seconds.
- `WORKER_QUEUES=email` makes a process take only those queues, so slow work can get a worker of its own.
- On a restart the running jobs get 10 seconds. A backup is stopped and tried again ten minutes later.
- Valkey needs `maxmemory-policy noeviction`, or it can throw jobs away.
- **No worker, no emails.** Monitoring shows "No worker" on each queue, and Server health shows it as down.
- "Pause" on the Queues page stops a queue, its timed jobs too, until someone presses Resume.

## Database backup

On when `BACKUP_KEY` is set. Every night `pg_dump` runs, the result is encrypted (AES-256-GCM) and goes to
the folder `database-backups/` in the R2 bucket in use. Backups older than `BACKUP_KEEP_DAYS` (14) are deleted.

- **Keep a copy of `BACKUP_KEY` away from the server.** Without it no backup can be opened.
- No storage integration in use: the backup stays in `BACKUP_DIR` on the server, and is lost together with it.
- `pg_dump` must be on the server, and not older than PostgreSQL itself.
- Uploaded files are not in it. With `FILE_STORAGE=local`, back up `UPLOAD_DIR` as well.
- **Server health > Database backup** turns yellow when the last one is older than 26 hours.
- To make one now: Monitoring > Jobs > `database-backup` > run now, or the command below.
- One upload can be 5 GB at most. A larger one fails and says so.

```bash
npm run db:backup -- now
npm run db:backup -- list
npm run db:backup -- get <name> [folder]      # downloads and decrypts it
```

Restore into an **empty** database first, look at it, and only then use it as the live one:

```bash
createdb -h localhost -U qwiksoo qwiksoo_restored      # or: sudo -u postgres createdb -O qwiksoo qwiksoo_restored
pg_restore -h localhost -U qwiksoo -d qwiksoo_restored --no-owner <file>.dump
```

Try this once a month. A backup nobody has restored is only a hope.

## Not built yet

`push`, `sms`, `files`, `payments` and `bookings` come with their own features.
