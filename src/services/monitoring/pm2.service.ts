// The processes pm2 runs for this app (System > Monitoring > Workers).
import { readFileSync } from "fs";
import os from "os";
import path from "path";
import type { ProcessDescription } from "pm2";
import { NotFoundError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";

type Pm2 = typeof import("pm2");
export type WorkerAction = "restart" | "reload";

const TIMEOUT_MS = 10_000;
const ANSWER_FIRST_MS = 500;

/** pm2.connect() starts pm2 when it isn't running, so look for it first. */
function isPm2Running(): boolean {
  try {
    const home = process.env.PM2_HOME ?? path.join(os.homedir(), ".pm2");
    process.kill(Number(readFileSync(path.join(home, "pm2.pid"), "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

// The pm2 client is one shared connection, so calls wait for each other.
let last: Promise<unknown> = Promise.resolve();

function withPm2<T>(call: (pm2: Pm2, done: (error: Error | null, result: T) => void) => void): Promise<T> {
  const next = last.then(async () => {
    // Loaded on first use, because it is large. `default`: the methods are not on the module itself.
    const { default: pm2 } = await import("pm2");
    return new Promise<T>((resolve, reject) => {
      let finished = false;
      const timer = setTimeout(() => finish(new Error("pm2 did not answer")), TIMEOUT_MS);
      const finish = (error: Error | null, result?: T) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        pm2.disconnect();
        if (error) reject(error);
        else resolve(result as T);
      };
      pm2.connect((error) => {
        if (error) finish(error);
        else if (!finished) call(pm2, finish);
      });
    });
  });
  last = next.catch(() => undefined);
  return next;
}

// Other apps on this server are never shown, so they can't be restarted from here.
const folder = (dir: string) => (process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir));
const isOurs = (p: ProcessDescription) => folder(p.pm2_env?.pm_cwd ?? "/") === folder(process.cwd());

/** `managed` is false when pm2 isn't running, as in development. */
export async function getWorkers() {
  if (!isPm2Running()) return { managed: false, items: [] };
  try {
    const list = await withPm2<ProcessDescription[]>((pm2, done) => pm2.list(done));
    const items = list.filter(isOurs).map((p) => {
      const startedAt = p.pm2_env?.pm_uptime;
      const status: string = p.pm2_env?.status ?? "unknown";
      return {
        id: p.pm_id ?? -1,
        name: p.name ?? "",
        pid: p.pid ?? null,
        status,
        cpu: p.monit?.cpu ?? 0,
        memory: p.monit?.memory ?? 0,
        restarts: p.pm2_env?.restart_time ?? 0,
        startedAt: status === "online" && startedAt ? new Date(startedAt).toISOString() : null,
        mode: String((p.pm2_env as { exec_mode?: string } | undefined)?.exec_mode ?? "").startsWith("cluster") ? "cluster" : "fork",
        /** The process that answers this request. */
        isSelf: p.pid === process.pid,
      };
    });
    return { managed: items.length > 0, items };
  } catch (error) {
    logger.warn("[monitoring] pm2 not read", { error });
    return { managed: false, items: [] };
  }
}

export type Workers = Awaited<ReturnType<typeof getWorkers>>;
type Worker = Workers["items"][number];

const act = (worker: Worker, action: WorkerAction) => withPm2<unknown>((pm2, done) => pm2[action](worker.id, done));

export async function findWorker(id: number): Promise<Worker> {
  const worker = (await getWorkers()).items.find((item) => item.id === id);
  if (!worker) throw new NotFoundError("This process no longer exists. Refresh the page.");
  return worker;
}

/** The process answering this request goes last and a moment later, so the answer still gets out. */
export async function runWorkerAction(workers: Worker[], action: WorkerAction): Promise<void> {
  for (const worker of workers.filter((item) => !item.isSelf)) await act(worker, action);
  const self = workers.find((item) => item.isSelf);
  if (self) {
    setTimeout(() => void act(self, action).catch((error: unknown) => logger.error("[monitoring] restart failed", { error })), ANSWER_FIRST_MS);
  }
}
