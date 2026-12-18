import { z } from "zod";

/** `/:id` for any uuid primary key. Validating it also keeps malformed ids away from Prisma. */
export const idParamSchema = z.object({ id: z.uuid("Invalid id") });

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const searchTermSchema = z.string().trim().max(100).optional();

/** A new password: 8 to 16 characters with upper and lower case, a number and a symbol. Same rules as the portal. */
export const newPasswordSchema = z
  .string()
  .min(8, "Use 8 to 16 characters")
  .max(16, "Use 8 to 16 characters")
  .regex(/[a-z]/, "Add a lowercase letter")
  .regex(/[A-Z]/, "Add an uppercase letter")
  .regex(/\d/, "Add a number")
  .regex(/[^A-Za-z0-9]/, "Add a symbol");

/** Trimmed and lowercased before the format check, so " Ann@X.com" is stored as "ann@x.com". */
export const emailSchema = z.string().trim().toLowerCase().max(255).pipe(z.email("Enter a valid email"));

export type IdParam = z.infer<typeof idParamSchema>;
