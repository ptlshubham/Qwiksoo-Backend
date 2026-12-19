import { runSeed } from "../../../../db/seed";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import * as redisService from "../../../../services/redis/redis.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { ConflictError } from "../../../../utils/api-errors";

// One run at a time: two would race on the create-if-missing rows. The lock is for other API processes.
let running = false;
const LOCK_KEY = "seed:lock";
const LOCK_SECONDS = 10 * 60;

const inProgress = () => new ConflictError("The seeder is already running", "SEED_IN_PROGRESS");

async function seedWithLock(): Promise<void> {
  const locked = await redisService.setIfNotExists(LOCK_KEY, 1, LOCK_SECONDS);
  if (!locked && (await redisService.ping())) throw inProgress();
  await runSeed().finally(() => redisService.del(LOCK_KEY));
}

export async function runDatabaseSeed(actor: PlatformUser, meta: SessionMeta) {
  if (running) throw inProgress();
  running = true;
  const startedAt = new Date();
  await seedWithLock().finally(() => {
    running = false;
  });
  const finishedAt = new Date();
  await writeAuditLog({ actor, category: "SETTINGS", action: "Ran the database seeder", metadata: { durationMs: finishedAt.getTime() - startedAt.getTime() }, meta });
  return { startedAt, finishedAt };
}
