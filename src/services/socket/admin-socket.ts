// The /admin side: who may connect from the portal, and what they follow.
import type { Socket } from "socket.io";
import { listAdminPermissions, listLiveSessions, loadPlatformSession } from "../../middleware/platform-auth.middleware";
import { ApiError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import type { PlatformUser } from "../../utils/request-context";
import { ADMIN_TOPICS, type AdminTopic } from "./socket-events";
import { countSocket } from "./socket-stats.service";
import { adminNamespace, onRecheck, topicRoom, type AdminNamespace } from "./socket.service";

type AdminSocket = Parameters<Parameters<AdminNamespace["use"]>[0]>[0];

/** Open tabs of one person on one process. */
const MAX_PER_PERSON = 20;
const MAX_EVENTS_PER_SECOND = 20;
/** Also cuts expired tokens, and anything a lost message missed. */
const RECHECK_MS = 60_000;

const userRoom = (adminUserId: string) => `user:${adminUserId}`;
const topicRooms = (permissions: string[]) =>
  (Object.keys(ADMIN_TOPICS) as AdminTopic[]).filter((topic) => permissions.includes(ADMIN_TOPICS[topic])).map(topicRoom);

/** What the portal reads as `err.data.code`. The reason itself stays in our log. */
function refusal(error: unknown): Error {
  countSocket("refused");
  if (!(error instanceof ApiError)) logger.warn("[socket] sign-in could not be checked", { error });
  const code = error instanceof ApiError ? error.code : "UNAVAILABLE";
  return Object.assign(new Error(code), { data: { code } });
}

async function signIn(nsp: AdminNamespace, socket: AdminSocket): Promise<void> {
  const token: unknown = socket.handshake.auth.token;
  // The token must not stay in memory for as long as the connection lives.
  socket.handshake.auth = {};
  const { user, jti, expiresAt } = await loadPlatformSession(typeof token === "string" ? token : "");
  if ((nsp.adapter.rooms.get(userRoom(user.id))?.size ?? 0) >= MAX_PER_PERSON) {
    throw new ApiError(429, "Too many open tabs", "TOO_MANY_CONNECTIONS");
  }
  socket.data = { adminUserId: user.id, sessionJti: jti, expiresAt, roleId: user.roleId, permissions: await listAdminPermissions(user) };
}

/** The portal sends nothing today, so anything in quantity is abuse. */
function limitEvents(socket: Socket): void {
  let second = 0;
  let count = 0;
  socket.onAny(() => {
    const now = Math.floor(Date.now() / 1000);
    count = now === second ? count + 1 : 1;
    second = now;
    if (count > MAX_EVENTS_PER_SECOND) socket.disconnect(true);
  });
}

async function updatePermissions(socket: AdminSocket, user: PlatformUser, permissions: string[]): Promise<void> {
  const { data } = socket;
  if (data.roleId === user.roleId && data.permissions.join() === permissions.join()) return;
  const rooms = topicRooms(permissions);
  for (const room of topicRooms(data.permissions)) if (!rooms.includes(room)) void socket.leave(room);
  await socket.join(rooms);
  data.roleId = user.roleId;
  data.permissions = permissions;
  socket.emit("permissions:changed");
}

async function recheck(nsp: AdminNamespace, adminUserId: string | null): Promise<void> {
  const sockets = [...nsp.sockets.values()].filter(({ data }) => !adminUserId || data.adminUserId === adminUserId);
  if (!sockets.length) return;
  try {
    const live = await listLiveSessions([...new Set(sockets.map(({ data }) => data.sessionJti))]);
    const permissions = new Map<string, string[]>();
    for (const socket of sockets) {
      const user = live.get(socket.data.sessionJti);
      if (!user || socket.data.expiresAt <= Date.now()) {
        socket.disconnect(true);
        continue;
      }
      if (!permissions.has(user.id)) permissions.set(user.id, await listAdminPermissions(user));
      await updatePermissions(socket, user, permissions.get(user.id)!);
    }
  } catch (error) {
    // Nobody is cut off because the database blinked: the next round checks again.
    logger.warn("[socket] sessions not rechecked", { error });
  }
}

/** Returns the timer, so closing can stop it. */
export function serveAdminSockets(): NodeJS.Timeout {
  const nsp = adminNamespace();

  // Checked before the connection is accepted, so nothing is ever sent to someone who isn't signed in.
  nsp.use((socket, next) => {
    signIn(nsp, socket).then(
      () => next(),
      (error: unknown) => next(refusal(error))
    );
  });

  nsp.on("connection", (socket) => {
    void socket.join([userRoom(socket.data.adminUserId), ...topicRooms(socket.data.permissions)]);
    limitEvents(socket as unknown as Socket);
  });

  onRecheck((adminUserId) => void recheck(nsp, adminUserId));
  return setInterval(() => void recheck(nsp, null), RECHECK_MS);
}
