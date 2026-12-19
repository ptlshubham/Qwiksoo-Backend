# Redis service

How the backend uses Redis for caching, and the rules for adding to it. Read this before writing
any code that reads or writes Redis.

## Setup

1. Run a Redis server locally. With Docker:
   ```bash
   docker run -d --name qwiksoo-redis -p 6379:6379 redis:8
   ```
   Any Redis-compatible server works (Redis, Valkey). The client is `ioredis`.
2. Set these in `.env` (defaults shown; see `.env.example`):
   ```
   REDIS_HOST=localhost
   REDIS_PORT=6379
   # REDIS_PASSWORD=
   REDIS_DB=0
   ```
3. Start the API. `[redis] connected` in the log means it is up. The API still starts if Redis is
   down, and keeps retrying in the background.

## Where things are

| File | What it holds |
|---|---|
| `src/config/redis.ts` | the connection: `redis` client, `queueConnection` for BullMQ, connect and disconnect |
| `queueConnection` in `src/config/redis.ts` | job queues only, used by `services/queue/`; BullMQ's keys start with `qwiksoo:queue` |
| `openSocketRedis` in `src/config/redis.ts` | two connections only for socket messages, used by `services/socket/` and nothing else |
| `src/services/redis/redis.service.ts` | every function that reads or writes Redis, plus `TTL` constants |

## Rules

1. **All Redis code lives in `src/services/redis/`.** Handlers, routes, middleware and other
   services call the functions in `redis.service.ts`. They never import `redis` from
   `src/config/redis.ts` and never call Redis commands themselves.
2. **Never write a Redis helper inside a handler.** If no function in `redis.service.ts` does what
   you need, add one there.
3. **A new function must be universal.** It takes the key (and TTL) as parameters and works for
   any key, not for one feature. Write `getMany(keys)`, not `getUserProfiles(userIds)`. Feature
   logic stays in the handler; only the Redis operation goes in the service.
4. **The caller passes the key.** No fixed keys inside the service. The service adds the
   `qwiksoo:` prefix itself, so never include it.
5. **Key format: `<feature>:<id>[:<id>]`**, e.g. `otp:9876543210`, `admin-permissions:<adminUserId>`.
   The first segment is the feature name: logs show only that part, and `deleteByPrefix("otp:")`
   clears the whole feature.
6. **Per-person data includes the person's id in the key**, so one person can never read
   another's cached value.
7. **Always give a TTL** when writing (`TTL.FIVE_MINUTES` and so on). The one exception is data that
   is rewritten on every change and reloaded from the database when missing, such as
   `integrations:active`: leave the TTL out and it never expires.
8. **Redis is a cache, not the source of truth.** A miss (`null`) is normal, including while Redis
   is down. Fall back to the database.

## Using it in a handler

```ts
import * as redisService from "../../../../services/redis/redis.service";
import { TTL } from "../../../../services/redis/redis.service";

const permissions = await redisService.getOrSet(`admin-permissions:${adminUserId}`, TTL.FIVE_MINUTES, () =>
  loadPermissionsFromDb(adminUserId)
);

await redisService.set(`otp:${phone}`, { codeHash, attempts: 0 }, TTL.FIVE_MINUTES);
const otp = await redisService.get<{ codeHash: string; attempts: number }>(`otp:${phone}`);
```

## Functions

| Function | What it does |
|---|---|
| `get<T>(key)` | the value, or `null` if missing or Redis is down |
| `set(key, value, ttl?)` | save for `ttl` seconds; without `ttl` it never expires (rule 7) |
| `setIfNotExists(key, value, ttl)` | save only if the key is free; a short lock so one caller wins a race |
| `getOrSet(key, ttl, load)` | the cached value, or load it, save it and return it |
| `del(key)` | delete one key |
| `exists(key)` | whether the key exists |
| `increment(key, ttl)` | add 1; the TTL starts on the first hit (attempt limits, quotas) |
| `incrementWindow(key, ttl)` | the same, with the milliseconds left until it starts again (rate limits) |
| `decrement(key)` | take 1 off a counter; it is deleted at 0 |
| `ttl(key)` | seconds left: `-1` no expiry, `-2` missing |
| `deleteByPrefix(prefix)` | delete every key starting with `prefix`, e.g. `"otp:"`, using SCAN |
| `incrementFields(hashes, fields)` | add many numbers to one or more hashes in one trip, each with its TTL (counters) |
| `getFields(keys)` | every field of several hashes; `{}` for a missing one |
| `setField(key, field, value, ttl)` | one field of a hash, as JSON; restarts the TTL of the whole hash |
| `removeFields(key, fields)` | delete fields of a hash |
| `ping()` | whether Redis answers right now |
| `serverInfo()` | version, memory and key count, for Monitoring |
