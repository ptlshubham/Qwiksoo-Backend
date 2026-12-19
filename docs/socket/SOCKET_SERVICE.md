# Socket service

Live updates for the portal, and later for the app. Read this before writing any socket code.

## How it works

```
portal  ->  /socket (load balancer or dev proxy)  ->  socket server, port 4001
                                                            |
                              API, workers  ->  Redis  -----+
```

1. The API saves the change to the database.
2. It calls `notifyChanged("errorLogs")`. Redis takes that to every socket server with someone in that topic.
3. Open pages that follow the topic load their data again from the API.

The socket only says that something changed, so a missed message loses nothing. After a reconnect
every live page loads its data again.

## Where things are

| File in `src/` | What it holds |
|---|---|
| `socket-server.ts` | the process: `npm run start:socket` |
| `services/socket/socket-events.ts` | topics and event names |
| `services/socket/socket.service.ts` | the functions to call: `notifyChanged`, `recheckStaffSockets` |
| `services/socket/admin-socket.ts` | who may connect to `/admin`, and which topics they get |
| `services/socket/socket-listener.ts` | the port, `/health` and the counters |
| `services/socket/socket-stats.service.ts` | the numbers on Monitoring > Live connections |

The portal's side is `core/services/socket/socket.service.ts`.

## Make a page live

1. Add the topic and its permission to `ADMIN_TOPICS`, and the same name to `LiveTopic` in the portal's `socket.interface.ts`.
2. Call `notifyChanged(topic)` after the data is saved. Inside a `$transaction`, call it after the commit.
3. In the page: `inject(SocketService).changes(topic).pipe(takeUntilDestroyed()).subscribe(() => reload)`.

Many changes within 2 seconds go out as one message, so calling it in a loop is fine.

## Running it

| | Development | Staging, production |
|---|---|---|
| Socket server | inside `npm run dev` | its own process: `npm run start:socket` |
| `SOCKET_IN_API` | on by default | off by default |

- The load balancer sends `/socket` to the socket servers with WebSocket upgrade on, and probes `GET /health` on that port.
  Its idle timeout must be above 60 seconds, because the server pings every 45.
- No sticky sessions are needed: polling is off, so any process can take any connection.
- Run at least two processes, and restart them one at a time.
- Needs Redis 7 or Valkey. `SOCKET_REDIS_HOST` gives sockets a Redis of their own.
- While Redis is down, open connections stay and new ones work, but a change only reaches people on the process it was made in.

## Not built yet

- [ ] **The app users' side (`/app`).** It needs user sign-in first. It gets its own namespace and token check, without a database query
  per connection: the signed token plus a "session ended" mark in Redis. The app waits a random 0 to 20 seconds before it reconnects.
- [ ] Help desk: when its API exists. The notification bell is built with the mobile app.
- [ ] Load test on Linux before launch: 10,000 connections on one process, then 50,000, then 200,000.
  Plan 10,000 per process until a test shows more. Raise the open-file limit and local port range first.
