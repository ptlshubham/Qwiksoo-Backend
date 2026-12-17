import type { Prisma } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import { logger } from "../../../../utils/logger";
import type { ListCompaniesQuery } from "../../../../validations/super-admin/companies.validation";

/**
 * Platform-side company management. These queries are deliberately NOT scoped by companyId:
 * platform staff work across tenants. That is only safe because every route reaching this
 * file is behind platformAuthMiddleware - never call these from a company route.
 */

export async function listCompanies(query: ListCompaniesQuery) {
  const where: Prisma.companyWhereInput = {
    isDeleted: false,
    ...(query.search ? { name: { contains: query.search, mode: "insensitive" } } : {}),
  };

  const [items, total] = await prisma.$transaction([
    prisma.company.findMany({
      where,
      select: {
        id: true,
        name: true,
        isActive: true,
        createdAt: true,
        _count: { select: { users: { where: { isDeleted: false } } } },
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.company.count({ where }),
  ]);

  return { items, total, page: query.page, pageSize: query.pageSize };
}

/**
 * Suspends or restores a company. Suspension takes effect on its users' next request:
 * authMiddleware checks company.isActive every time.
 */
export async function setCompanyStatus(platformUserId: string, companyId: string, isActive: boolean) {
  const company = await prisma.company.update({
    where: { id: companyId, isDeleted: false },
    data: { isActive },
    select: { id: true, name: true, isActive: true },
  });
  logger.info("[platform] company status changed", { companyId, isActive, platformUserId });
  return company;
}
