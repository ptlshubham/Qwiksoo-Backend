import "dotenv/config";
import prisma from "../config/dbPrisma";
import { hashPassword } from "../services/auth/password.service";
import { logger } from "../utils/logger";
import permissions from "./seed-data/permissions.json";

/**
 * npm run db:seed - idempotent, safe to run on every deploy.
 *
 *   1. Upserts every permission in seed-data/permissions.json. Never deletes one: see
 *      docs/permissions/ADDING_A_PERMISSION.md for renaming and removing.
 *   2. With SEED_PLATFORM_ADMIN_EMAIL + SEED_PLATFORM_ADMIN_PASSWORD, creates that platform
 *      SUPER_ADMIN if no platform user has that email.
 *   3. Outside production, with SEED_DEMO_COMPANY + SEED_DEMO_OWNER_EMAIL +
 *      SEED_DEMO_OWNER_PASSWORD, creates a demo company, its Owner role and owner user.
 */

const MIN_PASSWORD_LENGTH = 12;

function readPassword(name: string): string | undefined {
  const value = process.env[name];
  if (value && value.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return value;
}

async function seedPermissions(): Promise<void> {
  for (const permission of permissions) {
    await prisma.permission.upsert({
      where: { name: permission.name },
      create: { name: permission.name, description: permission.description },
      update: { description: permission.description, isActive: true },
    });
  }
  logger.info(`[seed] ${permissions.length} permission(s) upserted`);
}

async function seedPlatformAdmin(): Promise<void> {
  const email = process.env.SEED_PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
  const password = readPassword("SEED_PLATFORM_ADMIN_PASSWORD");
  if (!email || !password) return;

  const existing = await prisma.platform_user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    logger.info("[seed] platform admin already exists - unchanged");
    return;
  }

  await prisma.platform_user.create({
    data: { email, name: "Platform Admin", role: "SUPER_ADMIN", passwordHash: await hashPassword(password) },
  });
  logger.info("[seed] platform admin created");
}

async function seedDemoCompany(): Promise<void> {
  const companyName = process.env.SEED_DEMO_COMPANY?.trim();
  const email = process.env.SEED_DEMO_OWNER_EMAIL?.trim().toLowerCase();
  const password = readPassword("SEED_DEMO_OWNER_PASSWORD");
  if (!companyName || !email || !password) return;

  if (process.env.NODE_ENV === "production") {
    logger.warn("[seed] SEED_DEMO_* is ignored in production");
    return;
  }

  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    logger.info("[seed] demo owner already exists - unchanged");
    return;
  }

  const passwordHash = await hashPassword(password);
  await prisma.$transaction(async (tx) => {
    const company = await tx.company.create({ data: { name: companyName } });
    const role = await tx.role.create({ data: { companyId: company.id, name: "Owner", isOwner: true } });
    await tx.user.create({
      data: { companyId: company.id, roleId: role.id, email, firstName: "Owner", passwordHash },
    });
  });
  logger.info("[seed] demo company with owner created");
}

async function main(): Promise<void> {
  await seedPermissions();
  await seedPlatformAdmin();
  await seedDemoCompany();
}

main()
  .catch((error) => {
    logger.error("[seed] failed", { error });
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
