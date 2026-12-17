import { PrismaClient } from "@prisma/client";

/**
 * The one PrismaClient. Import `prisma` from here - never `new PrismaClient()` anywhere else
 * (check:code-rules fails the build on it). One client means one connection pool and one
 * place to add query extensions later.
 */

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma: PrismaClient =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.PRISMA_LOG_QUERIES === "true" ? ["query", "warn", "error"] : ["warn", "error"],
  });

// Reuse the client across nodemon restarts in development instead of opening a new pool each time.
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

export const connectPrisma = (): Promise<void> => prisma.$connect();
export const disconnectPrisma = (): Promise<void> => prisma.$disconnect();

export default prisma;
