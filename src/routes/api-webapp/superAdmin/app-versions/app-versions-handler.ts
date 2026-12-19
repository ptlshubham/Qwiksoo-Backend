import type { Prisma, sys_app_platform, sys_release_status, sys_update_type } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { STORE_URL, clearVersionCache, compareVersions } from "../../../../services/app-version/app-version.service";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import { BusinessLogicError, NotFoundError, ValidationError } from "../../../../utils/api-errors";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";

type Tx = Prisma.TransactionClient;

export interface ReleaseQuery {
  page: number;
  pageSize: number;
  platform?: sys_app_platform;
  status?: sys_release_status;
  search?: string;
}

export interface NewRelease {
  platform: sys_app_platform;
  version: string;
  build: number;
  updateType: sys_update_type;
  rolloutPercent: number;
  notes: string;
}

const MAX_BUILD = 2_100_000_000;
const PLATFORM_LABEL: Record<sys_app_platform, string> = { ANDROID: "Android", IOS: "iOS" };

const RELEASE_FIELDS = {
  id: true,
  platform: true,
  version: true,
  build: true,
  updateType: true,
  status: true,
  rolloutPercent: true,
  notes: true,
  releasedAt: true,
  releasedByName: true,
} satisfies Prisma.sys_app_releaseSelect;

type ReleaseRow = Prisma.sys_app_releaseGetPayload<{ select: typeof RELEASE_FIELDS }>;

// A higher build always has a higher version (addRelease), so the highest build is the latest release.
const newest = (tx: Tx, where: Prisma.sys_app_releaseWhereInput) =>
  tx.sys_app_release.findFirst({ where, select: { id: true, version: true, build: true }, orderBy: { build: "desc" } });

/** Everyone below this release must update. */
const findMinimum = (tx: Tx, platform: sys_app_platform) => newest(tx, { platform, status: "LIVE", updateType: "REQUIRED" });

/** One change at a time per platform, so each rule is checked against releases that can't move. Ends with the transaction. */
async function lockPlatform(tx: Tx, platform: sys_app_platform): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`app-release:${platform}`}))`;
}

/** Checks and changes one release under the platform's lock, with its audit row. `decide` throws when the change is not allowed. */
async function changeRelease(
  id: string,
  decide: (release: ReleaseRow, tx: Tx) => Promise<{ data: Prisma.sys_app_releaseUpdateInput; action: string }>,
  actor: PlatformUser,
  meta: SessionMeta
): Promise<ReleaseRow> {
  const updated = await prisma.$transaction(async (tx) => {
    const found = await tx.sys_app_release.findUnique({ where: { id }, select: { platform: true } });
    if (!found) throw new NotFoundError("Release not found");
    await lockPlatform(tx, found.platform);
    const { data, action } = await decide(await tx.sys_app_release.findUniqueOrThrow({ where: { id }, select: RELEASE_FIELDS }), tx);
    const row = await tx.sys_app_release.update({ where: { id }, data, select: RELEASE_FIELDS });
    await auditRelease(tx, row, action, actor, meta);
    return row;
  });
  await clearVersionCache(updated.platform);
  return updated;
}

const auditRelease = (tx: Tx, release: ReleaseRow, action: string, actor: PlatformUser, meta: SessionMeta) =>
  writeAuditLog(
    {
      actor,
      category: "SETTINGS",
      action,
      targetType: "app_release",
      targetId: release.id,
      targetLabel: `${PLATFORM_LABEL[release.platform]} ${release.version}`,
      metadata: { build: release.build, updateType: release.updateType, rolloutPercent: release.rolloutPercent },
      meta,
    },
    tx
  );

// ---------------------------------------------------------------- reading

export function listPlatforms() {
  return Promise.all(
    (["ANDROID", "IOS"] as const).map(async (platform) => {
      const [latest, minimum] = await Promise.all([newest(prisma, { platform }), findMinimum(prisma, platform)]);
      return {
        platform,
        latestVersion: latest?.version ?? null,
        latestBuild: latest?.build ?? null,
        minimumVersion: minimum?.version ?? null,
        storeUrl: STORE_URL[platform],
      };
    })
  );
}

export async function listReleases({ page, pageSize, platform, status, search }: ReleaseQuery) {
  const build = Number(search);
  const filters: Prisma.sys_app_releaseWhereInput = {
    status,
    ...(search && {
      OR: [
        { version: { contains: search } },
        { notes: { contains: search, mode: "insensitive" } },
        { releasedByName: { contains: search, mode: "insensitive" } },
        ...(Number.isInteger(build) && build > 0 && build <= MAX_BUILD ? [{ build }] : []),
      ],
    }),
  };
  const [items, byPlatform] = await Promise.all([
    prisma.sys_app_release.findMany({
      where: { ...filters, platform },
      select: RELEASE_FIELDS,
      orderBy: [{ releasedAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    // Counted without the platform, so every filter chip keeps its number.
    prisma.sys_app_release.groupBy({ by: ["platform"], where: filters, _count: { _all: true } }),
  ]);
  const countOf = (value: sys_app_platform) => byPlatform.find((row) => row.platform === value)?._count._all ?? 0;
  const counts = { ANDROID: countOf("ANDROID"), IOS: countOf("IOS") };
  return { items, total: platform ? counts[platform] : counts.ANDROID + counts.IOS, page, pageSize, counts };
}

// ---------------------------------------------------------------- changing

export async function addRelease(body: NewRelease, actor: PlatformUser, meta: SessionMeta) {
  const release = await prisma.$transaction(async (tx) => {
    await lockPlatform(tx, body.platform);
    const latest = await newest(tx, { platform: body.platform });
    if (latest && compareVersions(body.version, latest.version) <= 0) throw new ValidationError(`Enter a version higher than ${latest.version}`, "version");
    if (latest && body.build <= latest.build) throw new ValidationError(`Enter a build number higher than ${latest.build}`, "build");

    const row = await tx.sys_app_release.create({
      data: {
        platform: body.platform,
        version: body.version,
        build: body.build,
        updateType: body.updateType,
        rolloutPercent: body.rolloutPercent,
        notes: body.notes,
        status: body.rolloutPercent === 100 ? "LIVE" : "ROLLING_OUT",
        releasedByName: actor.name,
      },
      select: RELEASE_FIELDS,
    });
    await auditRelease(tx, row, "Added an app release", actor, meta);
    return row;
  });
  await clearVersionCache(release.platform);
  return release;
}

export function setReleaseStatus(id: string, status: Exclude<sys_release_status, "LIVE">, actor: PlatformUser, meta: SessionMeta) {
  return changeRelease(
    id,
    async (release, tx) => {
      if (status === "PAUSED") {
        if (release.status !== "ROLLING_OUT") throw new BusinessLogicError("Only a release that is rolling out can be paused");
        return { data: { status }, action: "Paused an app release" };
      }
      if (status === "ROLLING_OUT") {
        if (release.status !== "PAUSED") throw new BusinessLogicError("Only a paused release can be resumed");
        return { data: { status }, action: "Resumed an app release" };
      }
      if (release.status === "DEPRECATED") throw new BusinessLogicError("This release is already deprecated");
      if ((await findMinimum(tx, release.platform))?.id === id) throw new BusinessLogicError("This is the minimum version. Set a newer minimum first.");
      // People on it are asked to update, so there must be a newer version everyone can get.
      const newerLive = await newest(tx, { platform: release.platform, status: "LIVE", build: { gt: release.build } });
      if (!newerLive) throw new BusinessLogicError("Release a newer version to everyone before you deprecate this one");
      return { data: { status }, action: "Deprecated an app release" };
    },
    actor,
    meta
  );
}

export function setReleaseRollout(id: string, rolloutPercent: number, actor: PlatformUser, meta: SessionMeta) {
  return changeRelease(
    id,
    async (release) => {
      if (release.status !== "ROLLING_OUT" && release.status !== "PAUSED") throw new BusinessLogicError("This release is not rolling out");
      // Lowering it would not take the update back from people who already have it.
      if (rolloutPercent <= release.rolloutPercent) throw new BusinessLogicError(`Choose more than ${release.rolloutPercent}%, or pause the rollout`);
      return rolloutPercent === 100
        ? { data: { rolloutPercent, status: "LIVE" }, action: "Released an app version to everyone" }
        : { data: { rolloutPercent, status: "ROLLING_OUT" }, action: `Raised an app rollout to ${rolloutPercent}%` };
    },
    actor,
    meta
  );
}

export function setReleaseUpdateType(id: string, updateType: sys_update_type, actor: PlatformUser, meta: SessionMeta) {
  return changeRelease(
    id,
    async (release) => {
      if (release.status === "DEPRECATED") throw new BusinessLogicError("A deprecated release can't be changed");
      if (release.updateType === updateType) throw new BusinessLogicError(`This update is already ${updateType.toLowerCase()}`);
      return { data: { updateType }, action: `Made an app update ${updateType.toLowerCase()}` };
    },
    actor,
    meta
  );
}
