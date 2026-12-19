// Sends live updates. Save to the database first, then call these: a missed message must lose nothing.
// Works from any process (API, worker, socket server); Redis carries it to the process holding the socket.
import { createShardedAdapter } from "@socket.io/redis-adapter";
import { Server, type Namespace } from "socket.io";
import { env } from "../../config/env";
import { closeSocketRedis, openSocketRedis } from "../../config/redis";
import { isAllowedOrigin } from "../../middleware/origin-validation.middleware";
import type { AdminProcessEvents, AdminServerEvents, AdminSocketData, AdminTopic } from "./socket-events";

export type AdminNamespace = Namespace<Record<string, never>, AdminServerEvents, AdminProcessEvents, AdminSocketData>;

/** Changes to one topic within this time are sent as one message. */
const MERGE_MS = 2000;

let io: Server | null = null;
let listening = false;
let recheckHere: ((adminUserId: string | null) => void) | null = null;
const merging = new Map<AdminTopic, { again: boolean }>();

/** Called once when a process starts. Without it (scripts, the seeder) the send functions do nothing. */
export function openSockets(): Server {
  if (io) return io;
  const { pub, sub } = openSocketRedis();
  io = new Server({
    // Redis channels are shared by all its databases, so the name keeps environments apart.
    adapter: createShardedAdapter(pub, sub, { channelPrefix: `qwiksoo:socket:${env.NODE_ENV}:${env.REDIS_DB}` }),
    path: "/socket",
    // No polling: any process can take any connection, so the load balancer needs no sticky sessions.
    transports: ["websocket"],
    serveClient: false,
    pingInterval: 45_000,
    pingTimeout: 20_000,
    connectTimeout: 10_000,
    maxHttpBufferSize: 10_000,
    allowRequest: ({ headers: { origin } }, done) => done(null, !origin || isAllowedOrigin(origin, env.CORS_ORIGINS)),
  });
  return io;
}

export const adminNamespace = (): AdminNamespace => openSockets().of("/admin") as unknown as AdminNamespace;

export const topicRoom = (topic: AdminTopic) => `topic:${topic}`;

/** Tells open portal pages to load this topic again. The first call goes out at once. */
export function notifyChanged(topic: AdminTopic): void {
  if (!io) return;
  const current = merging.get(topic);
  if (current) {
    current.again = true;
    return;
  }
  const entry = { again: false };
  merging.set(topic, entry);
  adminNamespace().to(topicRoom(topic)).emit("changed", topic);
  setTimeout(() => {
    merging.delete(topic);
    if (entry.again) notifyChanged(topic);
  }, MERGE_MS).unref();
}

/**
 * Call after a session ends or a role changes, once it is committed. Every socket server then checks this
 * person (no id = everyone) against the database and cuts or updates their connections.
 */
export function recheckStaffSockets(adminUserId?: string): void {
  if (!io) return;
  // serverSideEmit reaches the other processes, not this one.
  adminNamespace().serverSideEmit("recheck", adminUserId ?? null);
  recheckHere?.(adminUserId ?? null);
}

export function onRecheck(handler: (adminUserId: string | null) => void): void {
  recheckHere = handler;
  adminNamespace().on("recheck", handler);
}

/** From now on this process takes connections, so closing has to end them too. */
export function markListening(): void {
  listening = true;
}

export async function closeSockets(): Promise<void> {
  if (!io) return;
  if (listening) await io.close();
  closeSocketRedis();
  io = null;
}
