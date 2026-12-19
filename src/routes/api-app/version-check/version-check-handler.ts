import { createHash } from "crypto";
import type { sys_app_platform } from "@prisma/client";
import { STORE_URL, compareVersions, getOfferedReleases } from "../../../services/app-version/app-version.service";

type VersionStatus = "UP_TO_DATE" | "UPDATE_AVAILABLE" | "UPDATE_REQUIRED";

/** The same install always gets the same answer for a release, and stays in as the percent goes up. */
function isInRollout(releaseId: string, percent: number, installId?: string): boolean {
  if (!installId) return false;
  return createHash("sha256").update(`${releaseId}:${installId}`).digest().readUInt32BE(0) % 100 < percent;
}

/** Can this version still be used, and is there an update to offer? */
export async function checkAppVersion(platform: sys_app_platform, version: string, installId?: string) {
  const releases = await getOfferedReleases(platform);
  const newer = releases.filter(
    (release) =>
      compareVersions(release.version, version) > 0 &&
      (release.status === "LIVE" || (release.status === "ROLLING_OUT" && isInRollout(release.id, release.rolloutPercent, installId)))
  );
  const latest = newer[0];
  const storeUrl = STORE_URL[platform];
  if (!latest) return { status: "UP_TO_DATE" as VersionStatus, shouldPrompt: false, latestVersion: null, notes: null, storeUrl };

  // Every newer release counts, not only the latest: a required one must not be lost behind an optional one.
  const required = newer.some((release) => release.updateType === "REQUIRED");
  const isDeprecated = releases.some((release) => release.version === version && release.status === "DEPRECATED");
  return {
    status: (required ? "UPDATE_REQUIRED" : "UPDATE_AVAILABLE") as VersionStatus,
    /** False for an optional update: the store shows it and the app stays quiet. */
    shouldPrompt: required || isDeprecated || newer.some((release) => release.updateType === "RECOMMENDED"),
    latestVersion: latest.version,
    notes: latest.notes,
    storeUrl,
  };
}
