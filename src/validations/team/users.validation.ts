import { z } from "zod";
import { emailSchema, newPasswordSchema, paginationQuerySchema, searchTermSchema } from "../common.validation";

// No companyId in any of these: the tenant comes from the token (SECURITY_RULES.md §3), and
// validate() strips undeclared keys, so a companyId sent in the body never reaches the handler.

export const listUsersQuerySchema = paginationQuerySchema.extend({
  search: searchTermSchema,
});

export const createUserBodySchema = z.object({
  email: emailSchema,
  firstName: z.string().trim().min(1, "Required").max(100),
  lastName: z.string().trim().max(100).optional(),
  roleId: z.uuid("Invalid role").optional(),
  password: newPasswordSchema,
});

export const updateUserBodySchema = z
  .object({
    firstName: z.string().trim().min(1, "Required").max(100),
    lastName: z.string().trim().max(100).nullable(),
    roleId: z.uuid("Invalid role").nullable(),
    isActive: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, "Nothing to update");

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type CreateUserBody = z.infer<typeof createUserBodySchema>;
export type UpdateUserBody = z.infer<typeof updateUserBodySchema>;
