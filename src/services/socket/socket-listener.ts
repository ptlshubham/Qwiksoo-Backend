// Takes the connections, on its own port. Runs in socket-server.ts, or inside the API when SOCKET_IN_API is on.
import http from "http";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import { serveAdminSockets } from "./admin-socket";
import { countSocket, startSocketStats } from "./socket-stats.service";
import { adminNamespace, closeSockets, markListening, openSockets } from "./socket.service";

type Packet = { type: string };

const countSent = ({ type }: Packet) => void (type === "message" && countSocket("sent"));
const countReceived = ({ type }: Packet) => void (type === "message" && countSocket("received"));

/** Public: the load balancer's probe. Everything else on this port is the socket itself. */
const answer: http.RequestListener = (req, res) => {
  const ok = req.url === "/health";
  res.writeHead(ok ? 200 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: ok, message: ok ? "ok" : "Not found" }));
};

/** Rejects when the port is taken. The function it returns closes every connection. */
export async function startSocketListener(): Promise<() => Promise<void>> {
  const server = http.createServer(answer);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.SOCKET_PORT, resolve);
  });

  const io = openSockets();
  // Only /admin exists. A connection to "/" would otherwise be accepted without a sign-in.
  io.use((_socket, next) => next(new Error("NOT_FOUND")));
  const recheckTimer = serveAdminSockets();
  io.attach(server);
  markListening();
  io.engine.on("connection", (raw) => {
    countSocket("opened");
    // Socket.io keeps the first HTTP request of every connection, and nothing here reads it.
    raw.request = null;
    raw.on("packetCreate", countSent);
    raw.on("packet", countReceived);
  });

  const stopStats = await startSocketStats(env.SOCKET_PORT, () => ({
    connections: io.engine.clientsCount,
    staff: adminNamespace().sockets.size,
  }));
  logger.info(`Qwiksoo sockets listening on port ${env.SOCKET_PORT}`);

  return async () => {
    clearInterval(recheckTimer);
    await stopStats();
    await closeSockets();
  };
}
