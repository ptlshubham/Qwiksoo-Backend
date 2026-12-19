// Each socket server writes its numbers to Redis every 10 seconds; Monitoring and Server health read them.
import os from "os";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";

const KEY = "socket-servers";
const BEAT_MS = 10_000;
/** A process that missed three beats is gone. */
const STALE_MS = 35_000;
/** Beats in a minute. */
const KEPT = 60_000 / BEAT_MS;

export interface SocketServerStats {
  id: string;
  host: string;
  pid: number;
  port: number;
  startedAt: string;
  updatedAt: string;
  connections: number;
  staff: number;
  openedLastMinute: number;
  refusedLastMinute: number;
  sentPerSecond: number;
  receivedPerSecond: number;
  memory: number;
}

type Counter = "opened" | "refused" | "sent" | "received";

const counts: Record<Counter, number> = { opened: 0, refused: 0, sent: 0, received: 0 };

export function countSocket(counter: Counter): void {
  counts[counter] += 1;
}

const id = `${os.hostname()}:${process.pid}`;

/** Starts the beat. The function it returns stops it and takes this process off the list. */
export async function startSocketStats(port: number, read: () => { connections: number; staff: number }): Promise<() => Promise<void>> {
  const startedAt = new Date().toISOString();
  const history = [{ ...counts, at: Date.now() }];

  const beat = async () => {
    const now = { ...counts, at: Date.now() };
    const first = history[0];
    history.push(now);
    if (history.length > KEPT) history.shift();
    const perSecond = (counter: Counter) => Math.round(((now[counter] - first[counter]) / Math.max(1, (now.at - first.at) / 1000)) * 10) / 10;
    const stats: SocketServerStats = {
      id,
      host: os.hostname(),
      pid: process.pid,
      port,
      startedAt,
      updatedAt: new Date(now.at).toISOString(),
      ...read(),
      openedLastMinute: now.opened - first.opened,
      refusedLastMinute: now.refused - first.refused,
      sentPerSecond: perSecond("sent"),
      receivedPerSecond: perSecond("received"),
      memory: process.memoryUsage().rss,
    };
    await redisService.setField(KEY, id, stats, redisService.TTL.HOUR);
  };

  await beat();
  const timer = setInterval(() => void beat().catch((error: unknown) => logger.warn("[socket] numbers not saved", { error })), BEAT_MS);
  return async () => {
    clearInterval(timer);
    await redisService.removeFields(KEY, [id]);
  };
}

export async function getSocketServers(): Promise<{ connected: boolean; items: SocketServerStats[] }> {
  if (!(await redisService.ping())) return { connected: false, items: [] };
  const [fields] = await redisService.getFields([KEY]);
  const all = Object.values(fields).map((value) => JSON.parse(value) as SocketServerStats);
  const items = all.filter((item) => Date.now() - Date.parse(item.updatedAt) < STALE_MS);
  const gone = all.filter((item) => !items.includes(item)).map((item) => item.id);
  if (gone.length) await redisService.removeFields(KEY, gone);
  return { connected: true, items: items.sort((a, b) => a.id.localeCompare(b.id)) };
}
