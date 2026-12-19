import prisma from "../../../../config/dbPrisma";
import {
  CHECK_SECONDS,
  dayKey,
  getHealthSnapshot,
  HISTORY_DAYS,
  OUTSIDE_CHECK_SECONDS,
  type ServiceState,
} from "../../../../services/health/health-check.service";
import { runAllChecks } from "../../../../services/health/server-health.service";

const FAILED_FOR_DOWN = 3;
const SLOW_FOR_DEGRADED = 3;
const MAX_INCIDENTS = 20;

interface DayCount {
  checks: number;
  failedChecks: number;
  slowChecks: number;
}

function dayState({ failedChecks, slowChecks }: DayCount): ServiceState {
  if (failedChecks >= FAILED_FOR_DOWN) return "DOWN";
  return failedChecks || slowChecks >= SLOW_FOR_DEGRADED ? "DEGRADED" : "OPERATIONAL";
}

/** Rounded down, so one failed check never reads as 100%. null = no checks. */
const uptime = (checks: number, failed: number) => (checks ? Math.floor(((checks - failed) / checks) * 10_000) / 100 : null);

function p95(latencies: number[]): number | null {
  const sorted = [...latencies].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null;
}

export async function getHealthReport() {
  const today = new Date();
  // At noon, so a clock change never skips or repeats a day.
  const dates = Array.from({ length: HISTORY_DAYS }, (_, i) =>
    dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (HISTORY_DAYS - 1 - i), 12))
  );
  const since = new Date(dates[0]);

  const [snapshot, rows, incidents] = await Promise.all([
    getHealthSnapshot(),
    prisma.sys_service.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" },
      include: { days: { where: { day: { gte: since } } } },
    }),
    prisma.sys_incident.findMany({
      where: { OR: [{ resolvedAt: null }, { startedAt: { gte: since } }] },
      orderBy: { startedAt: "desc" },
      take: MAX_INCIDENTS,
      select: { id: true, title: true, impact: true, summary: true, startedAt: true, resolvedAt: true, service: { select: { name: true } } },
    }),
  ]);

  return {
    checkedAt: snapshot?.ranAt ?? null,
    checkSeconds: CHECK_SECONDS,
    outsideCheckSeconds: OUTSIDE_CHECK_SECONDS,
    services: rows.map(({ id, key, name, target, icon, days }) => {
      const status = snapshot?.services[key];
      const byDay = new Map(days.map((day) => [day.day.toISOString().slice(0, 10), day]));
      const total = (field: keyof DayCount) => days.reduce((sum, day) => sum + day[field], 0);
      return {
        id,
        key,
        name,
        target,
        icon,
        /** null = not set up, or not checked yet (then checkedAt is null too). */
        state: status?.state ?? null,
        error: status?.error ?? null,
        checkedAt: status?.checkedAt ?? null,
        p95Ms: p95(status?.latencies ?? []),
        uptimePercent: uptime(total("checks"), total("failedChecks")),
        days: dates.map((date) => {
          const day = byDay.get(date);
          return { date, state: day ? dayState(day) : null, uptimePercent: day ? uptime(day.checks, day.failedChecks) : null };
        }),
      };
    }),
    endpoints: snapshot?.endpoints ?? [],
    incidents: incidents.map(({ service, ...incident }) => ({ ...incident, service: service.name })),
  };
}

export async function runChecksNow() {
  await runAllChecks();
  return getHealthReport();
}
