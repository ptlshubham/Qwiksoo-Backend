// Live numbers of the server, its disk, PostgreSQL and Redis (System > Monitoring). Nothing is cached.
import { statfs } from "fs/promises";
import os from "os";
import path from "path";
import prisma from "../../config/dbPrisma";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";

const CPU_SAMPLE_MS = 200;

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

export function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

/** Load averages are always 0 on Windows, so the CPU is measured over a short moment instead. */
async function cpuPercent(): Promise<number> {
  const before = cpuTimes();
  await new Promise((resolve) => setTimeout(resolve, CPU_SAMPLE_MS));
  const after = cpuTimes();
  const total = after.total - before.total;
  return percent(total - (after.idle - before.idle), total);
}

export async function getSystemMetrics() {
  const cpus = os.cpus();
  const total = os.totalmem();
  const free = os.freemem();
  const memory = process.memoryUsage();
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    hostname: os.hostname(),
    uptimeSeconds: Math.round(os.uptime()),
    cpu: {
      model: cpus[0]?.model.trim() ?? null,
      speedMhz: cpus[0]?.speed ?? null,
      cores: cpus.length,
      percent: await cpuPercent(),
      load: os.platform() === "win32" ? null : os.loadavg(),
    },
    memory: { total, free, used: total - free, percent: percent(total - free, total) },
    process: {
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
    },
  };
}

/** The disk the API runs from. null when the system can't tell. */
export async function getStorageMetrics() {
  try {
    const stat = await statfs(process.cwd());
    const total = stat.blocks * stat.bsize;
    const free = stat.bfree * stat.bsize;
    return {
      mountPoint: path.parse(process.cwd()).root,
      total,
      used: total - free,
      free,
      available: stat.bavail * stat.bsize,
      percent: percent(total - free, total),
    };
  } catch (error) {
    logger.warn("[monitoring] disk not read", { error });
    return null;
  }
}

interface PostgresRow {
  version: string;
  uptimeSeconds: number;
  connections: number;
  activeQueries: number;
  idleInTransaction: number;
  maxConnections: number;
  databaseSize: number;
}

interface QueryRow {
  pid: number;
  state: string;
  durationSeconds: number;
  query: string;
}

/** null when the database does not answer. Aliases are quoted (PostgreSQL lower-cases them otherwise), and these two queries leave themselves out. */
export async function getPostgresMetrics() {
  try {
    const [[row], longestQueries] = await Promise.all([
      prisma.$queryRaw<PostgresRow[]>`
        SELECT current_setting('server_version') AS "version",
               EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::int AS "uptimeSeconds",
               count(*)::int AS "connections",
               count(*) FILTER (WHERE state = 'active' AND query NOT LIKE '%pg_stat_activity%')::int AS "activeQueries",
               count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS "idleInTransaction",
               current_setting('max_connections')::int AS "maxConnections",
               pg_database_size(current_database())::float8 AS "databaseSize"
        FROM pg_stat_activity
        WHERE backend_type = 'client backend'`,
      // Values written into the SQL are hidden: they can be personal data.
      prisma.$queryRaw<QueryRow[]>`
        SELECT pid, state,
               GREATEST(0, EXTRACT(EPOCH FROM now() - query_start))::int AS "durationSeconds",
               left(btrim(regexp_replace(regexp_replace(query, '''[^'']*''', '''?''', 'g'), '\\s+', ' ', 'g')), 200) AS "query"
        FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND datname = current_database() AND query NOT LIKE '%pg_stat_activity%'
          AND state <> 'idle' AND query_start IS NOT NULL
        ORDER BY query_start
        LIMIT 5`,
    ]);
    return { ...row, longestQueries };
  } catch (error) {
    logger.warn("[monitoring] PostgreSQL not read", { error });
    return null;
  }
}

/** null when Redis (or Valkey) is not connected. */
export async function getValkeyMetrics() {
  const server = await redisService.serverInfo();
  if (!server) return null;
  const { info, keys } = server;
  return {
    product: info.valkey_version ? "Valkey" : "Redis",
    version: info.valkey_version ?? info.redis_version ?? null,
    os: info.os ?? null,
    uptimeSeconds: Number(info.uptime_in_seconds ?? 0),
    connectedClients: Number(info.connected_clients ?? 0),
    usedMemory: Number(info.used_memory ?? 0),
    peakMemory: Number(info.used_memory_peak ?? 0),
    /** 0 = no limit is set. */
    maxMemory: Number(info.maxmemory ?? 0),
    totalKeys: keys,
    commandsProcessed: Number(info.total_commands_processed ?? 0),
    evictedKeys: Number(info.evicted_keys ?? 0),
    keyspaceHits: Number(info.keyspace_hits ?? 0),
    keyspaceMisses: Number(info.keyspace_misses ?? 0),
  };
}

export type SystemMetrics = Awaited<ReturnType<typeof getSystemMetrics>>;
export type StorageMetrics = Awaited<ReturnType<typeof getStorageMetrics>>;
export type PostgresMetrics = Awaited<ReturnType<typeof getPostgresMetrics>>;
export type ValkeyMetrics = Awaited<ReturnType<typeof getValkeyMetrics>>;
