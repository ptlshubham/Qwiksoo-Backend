import type { Prisma } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import { BusinessLogicError, ConflictError, NotFoundError } from "../../../../utils/api-errors";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";

type Tx = Prisma.TransactionClient;

interface Migration {
  /** Never change it once applied somewhere: the audit log finds the last run by it. */
  name: string;
  title: string;
  description: string;
  /** Reads only. One line per change still needed; empty when there is nothing to do. */
  check: (tx: Tx) => Promise<string[]>;
  run: (tx: Tx) => Promise<void>;
}

const AUDIT_TARGET = "migration";
const APPLY_TIMEOUT_MS = 60_000;

async function missingColumns(tx: Tx, table: string, columns: string[]): Promise<string[]> {
  const rows = await tx.$queryRaw<{ name: string }[]>`
    SELECT column_name::text AS name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table}`;
  const existing = new Set(rows.map((row) => row.name));
  return columns.filter((column) => !existing.has(column)).map((column) => `Add column ${column} to ${table}`);
}

// Add a migration here and it shows on System > Migrations. A column it adds must be in schema.prisma too.
const MIGRATIONS: Migration[] = [
  {
    name: "sample-audit-log-user-agent",
    title: "Sample: browser column in the audit log",
    description: "An example to copy. Adds the userAgent column to admin_audit_log if it is missing.",
    check: (tx) => missingColumns(tx, "admin_audit_log", ["userAgent"]),
    run: async (tx) => {
      await tx.$executeRaw`ALTER TABLE admin_audit_log ADD COLUMN IF NOT EXISTS "userAgent" VARCHAR(500)`;
    },
  },
];

function findMigration(name: string): Migration {
  const migration = MIGRATIONS.find((item) => item.name === name);
  if (!migration) throw new NotFoundError("Migration not found");
  return migration;
}

export async function listMigrations() {
  const runs = await prisma.admin_audit_log.findMany({
    where: { targetType: AUDIT_TARGET, targetId: { in: MIGRATIONS.map((item) => item.name) }, failed: false },
    select: { targetId: true, actorName: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    distinct: ["targetId"],
  });
  return MIGRATIONS.map(({ name, title, description }) => {
    const last = runs.find((run) => run.targetId === name);
    return { name, title, description, lastApplied: last ? { at: last.createdAt, by: last.actorName } : null };
  });
}

export async function checkMigration(name: string) {
  return { changes: await findMigration(name).check(prisma) };
}

export async function applyMigration(name: string, actor: PlatformUser, meta: SessionMeta) {
  const migration = findMigration(name);
  return prisma.$transaction(
    async (tx) => {
      // One migration at a time across every server; the lock ends with the transaction.
      const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('qwiksoo:migrations')) AS locked`;
      if (!lock?.locked) throw new ConflictError("Another migration is running. Try again in a moment.", "MIGRATION_IN_PROGRESS");

      const changes = await migration.check(tx);
      if (changes.length === 0) throw new BusinessLogicError("This migration is not needed. The database already has its changes.", "MIGRATION_NOT_NEEDED");
      await migration.run(tx);
      if ((await migration.check(tx)).length > 0) {
        throw new BusinessLogicError("The migration did not make all its changes, so nothing was saved.", "MIGRATION_INCOMPLETE");
      }
      await writeAuditLog(
        {
          actor,
          category: "SETTINGS",
          action: "Applied a database migration",
          targetType: AUDIT_TARGET,
          targetId: migration.name,
          targetLabel: migration.title,
          metadata: { changes },
          meta,
        },
        tx
      );
      return { applied: changes };
    },
    { timeout: APPLY_TIMEOUT_MS }
  );
}
