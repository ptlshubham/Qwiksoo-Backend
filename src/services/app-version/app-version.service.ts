// Shared by the admin portal (superAdmin/app-versions) and the app's launch check (api-app/version-check).
import type { sys_app_platform } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import * as redisService from "../redis/redis.service";

export const VERSION_PATTERN = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

/** The store page the app's Update button opens. iOS: add the link once the app is listed in the App Store. */
export const STORE_URL: Record<sys_app_platform, string | null> = {
  ANDROID: "https://play.google.com/store/apps/details?id=com.qwiksoo.app",
  IOS: null,
};

const cacheKey = (platform: sys_app_platform) => `app-versions:${platform}`;

/** Below 0 when a is older than b, 0 when equal. Compares numbers, so 2.10.0 is above 2.9.3. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** Newest first, without paused ones. Cached: the app asks at every launch. */
export const getOfferedReleases = (platform: sys_app_platform) =>
  redisService.getOrSet(cacheKey(platform), redisService.TTL.MINUTE, () =>
    prisma.sys_app_release.findMany({
      where: { platform, status: { not: "PAUSED" } },
      select: { id: true, version: true, updateType: true, status: true, rolloutPercent: true, notes: true },
      orderBy: { build: "desc" },
    })
  );

/** Call after every change to a platform's releases. */
export const clearVersionCache = (platform: sys_app_platform) => redisService.del(cacheKey(platform));
