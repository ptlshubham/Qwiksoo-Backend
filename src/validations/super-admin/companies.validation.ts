import { z } from "zod";
import { paginationQuerySchema, searchTermSchema } from "../common.validation";

export const listCompaniesQuerySchema = paginationQuerySchema.extend({
  search: searchTermSchema,
});

export const companyStatusBodySchema = z.object({
  isActive: z.boolean(),
});

export type ListCompaniesQuery = z.infer<typeof listCompaniesQuerySchema>;
export type CompanyStatusBody = z.infer<typeof companyStatusBodySchema>;
