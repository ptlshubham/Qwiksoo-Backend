import prisma from "../../config/dbPrisma";
import { NotFoundError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import { deleteFile, uploadFile } from "./storage.service";

// Staff profile photos. The file goes through storage.service (type checked from the bytes);
// admin_user.avatarKey keeps its key, and responses build the link with fileUrl(avatarKey).

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const FOLDER = "avatars";

/** Saves the new photo, then deletes the old one. Returns the new link. */
export async function setAvatar(adminUserId: string, data: Buffer): Promise<string> {
  const previous = await currentKey(adminUserId);
  const stored = await uploadFile({ data, folder: FOLDER, kinds: ["image"], maxBytes: AVATAR_MAX_BYTES });
  await prisma.admin_user
    .update({ where: { id: adminUserId, isDeleted: false }, data: { avatarKey: stored.key }, select: { id: true } })
    .catch(async (error: unknown) => {
      await dropFile(stored.key);
      throw error;
    });
  await dropFile(previous);
  return stored.url;
}

/** False when there was no photo. */
export async function removeAvatar(adminUserId: string): Promise<boolean> {
  const previous = await currentKey(adminUserId);
  if (!previous) return false;
  await prisma.admin_user.update({ where: { id: adminUserId, isDeleted: false }, data: { avatarKey: null }, select: { id: true } });
  await dropFile(previous);
  return true;
}

async function currentKey(adminUserId: string): Promise<string | null> {
  const row = await prisma.admin_user.findFirst({ where: { id: adminUserId, isDeleted: false }, select: { avatarKey: true } });
  if (!row) throw new NotFoundError("Account not found");
  return row.avatarKey;
}

// A file left behind costs storage, not correctness, so a failed delete is logged and skipped.
async function dropFile(key: string | null): Promise<void> {
  if (!key) return;
  await deleteFile(key).catch((error: unknown) => logger.warn("[avatar] old photo not deleted", { key, error }));
}
