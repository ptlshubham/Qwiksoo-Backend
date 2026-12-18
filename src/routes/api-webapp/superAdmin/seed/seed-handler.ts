import { runSeed } from "../../../../db/seed";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { ConflictError } from "../../../../utils/api-errors";

// One run at a time in this process: two runs would race on the create-if-missing rows.
let running = false;

export async function runDatabaseSeed(actor: PlatformUser, meta: SessionMeta) {
  if (running) throw new ConflictError("The seeder is already running", "SEED_IN_PROGRESS");
  running = true;
  const startedAt = new Date();
  await runSeed().finally(() => {
    running = false;
  });
  const finishedAt = new Date();
  await writeAuditLog({ actor, category: "SETTINGS", action: "Ran the database seeder", metadata: { durationMs: finishedAt.getTime() - startedAt.getTime() }, meta });
  return { startedAt, finishedAt };
}
