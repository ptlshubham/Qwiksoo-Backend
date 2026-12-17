import { z } from "zod";

/** `/:id` for any uuid primary key. Validating it also keeps malformed ids away from Prisma. */
export const idParamSchema = z.object({ id: z.uuid("Invalid id") });

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const searchTermSchema = z.string().trim().max(100).optional();

/** A new password. bcrypt ignores everything past 72 bytes, so longer is refused, not truncated. */
export const newPasswordSchema = z
  .string()
  .min(12, "Use at least 12 characters")
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, "Use at most 72 bytes");

/** Trimmed and lowercased before the format check, so " Ann@X.com" is stored as "ann@x.com". */
export const emailSchema = z.string().trim().toLowerCase().max(255).pipe(z.email("Enter a valid email"));

export type IdParam = z.infer<typeof idParamSchema>;
