import "dotenv/config";
import type { Prisma, admin_department, admin_permission_action, admin_user_status, sys_integration_mode } from "@prisma/client";
import { existsSync, readFileSync } from "fs";
import path from "path";
import prisma from "../config/dbPrisma";
import { connectRedis, disconnectRedis } from "../config/redis";
import { hashPassword } from "../services/auth/password.service";
import { HEALTH_SERVICES } from "../services/health/health-check.service";
import { INTEGRATION_PROVIDERS, isSecretKind, refreshIntegrations, type StoredSettings } from "../services/integrations/integration.service";
import { EMAIL_TEMPLATES, refreshEmailTemplates, renderTemplate, type EmailTemplateName } from "../services/mail/email-template.service";
import { logger } from "../utils/logger";
import { newPasswordSchema } from "../validations/common.validation";
import adminPermissions from "./seed-data/admin-permissions.json";
import devAdmin from "./seed-data/dev-admin.json";

// Idempotent, safe on every deploy. --super-admin (npm run db:admin): admin permissions, the Super
// admin role and one super admin, then prints its sign-in. --admin-only: also the integrations and
// email templates. Otherwise also the developer data in seed-data/dev-admin.json (development and
// test only).
// The full seed also runs from the admin portal: POST /superAdmin/seed.

const NODE_ENV = process.env.NODE_ENV ?? "development";
const IS_DEV = NODE_ENV === "development" || NODE_ENV === "test";
const SUPER_ADMIN_ROLE = "Super admin";
const DEV_EMAIL_DOMAIN = "qwiksoo.test";

// Local login for development and test only. Deployed environments must set SEED_PLATFORM_ADMIN_*.
const DEV_ADMIN_EMAIL = "admin@gmail.com";
const DEV_ADMIN_PASSWORD = "Admin@123";

// From src/ in both cases, so the API (running from dist/) reads the same files as ts-node.
const SEED_DATA_DIR = path.resolve(__dirname, "..", "..", "src", "db", "seed-data");

export interface SuperAdminAccount {
  id: string;
  email: string;
  created: boolean;
  /** Only the development default; a password from the environment is never printed. */
  devPassword: string | null;
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const devEmailFor = (name: string) => `${name.toLowerCase().replace(/\s+/g, ".")}@${DEV_EMAIL_DOMAIN}`;

function readPassword(name: string): string | undefined {
  const value = process.env[name];
  const problem = value ? newPasswordSchema.safeParse(value).error?.issues[0]?.message : undefined;
  if (problem) throw new Error(`${name}: ${problem}`);
  return value;
}

/** Admin permission names matching patterns such as "marketplace.*.*" or "*.*.view". */
function grant(patterns: string[]): string[] {
  const tests = patterns.map((p) => new RegExp(`^${p.replace(/\./g, "\\.").replace(/\*/g, "[a-z_]+")}$`));
  return adminPermissions
    .flatMap((group) => group.permissions.map((p) => p.name))
    .filter((name) => tests.some((test) => test.test(name)));
}

// ---------------------------------------------------------------- admin portal basics

async function seedAdminPermissions(): Promise<void> {
  let count = 0;
  for (const group of adminPermissions) {
    for (const permission of group.permissions) {
      const [, resource, action] = permission.name.split(".");
      const data = {
        module: group.module,
        resource,
        action: action.toUpperCase() as admin_permission_action,
        description: permission.description,
      };
      await prisma.admin_permission.upsert({
        where: { name: permission.name },
        create: { name: permission.name, ...data },
        update: { ...data, isActive: true },
      });
      count += 1;
    }
  }
  logger.info(`[seed] ${count} admin permission(s) upserted in ${adminPermissions.length} module(s)`);
}

async function seedPlatformAdmin(): Promise<SuperAdminAccount | null> {
  const role = await prisma.admin_role.upsert({
    where: { name: SUPER_ADMIN_ROLE },
    create: {
      name: SUPER_ADMIN_ROLE,
      description: "Every permission, including roles, employees and system settings.",
      isLocked: true,
    },
    update: { isLocked: true, isDeleted: false },
    select: { id: true },
  });

  const email = process.env.SEED_PLATFORM_ADMIN_EMAIL?.trim().toLowerCase() ?? (IS_DEV ? DEV_ADMIN_EMAIL : undefined);
  const envPassword = readPassword("SEED_PLATFORM_ADMIN_PASSWORD");
  const password = envPassword ?? (IS_DEV ? DEV_ADMIN_PASSWORD : undefined);
  if (!email || !password) {
    logger.warn(`[seed] SEED_PLATFORM_ADMIN_EMAIL / SEED_PLATFORM_ADMIN_PASSWORD not set (NODE_ENV ${NODE_ENV}) - no super admin created`);
    return null;
  }

  const existing = await prisma.admin_user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    logger.info("[seed] super admin already exists - unchanged");
    return { id: existing.id, email, created: false, devPassword: null };
  }

  const row = await prisma.admin_user.create({
    data: {
      email,
      name: "Platform Admin",
      roleId: role.id,
      department: "LEADERSHIP",
      status: "ACTIVE",
      passwordHash: await hashPassword(password),
      passwordChangedAt: new Date(),
    },
    select: { id: true },
  });
  logger.info("[seed] super admin created");
  return { id: row.id, email, created: true, devPassword: envPassword ? null : password };
}

// ---------------------------------------------------------------- developer data (development and test only)

async function seedDevRoles(): Promise<Map<string, string>> {
  const [rows, superAdmin] = await Promise.all([
    prisma.admin_permission.findMany({ select: { id: true, name: true } }),
    prisma.admin_role.findUniqueOrThrow({ where: { name: SUPER_ADMIN_ROLE }, select: { id: true } }),
  ]);
  const idByName = new Map(rows.map((p) => [p.name, p.id]));
  const roleIds = new Map([[SUPER_ADMIN_ROLE, superAdmin.id]]);

  // Roles are reset to the file on every run.
  for (const role of devAdmin.roles) {
    const permissionIds = grant(role.permissions).flatMap((name) => idByName.get(name) ?? []);
    const saved = await prisma.$transaction(async (tx) => {
      const row = await tx.admin_role.upsert({
        where: { name: role.name },
        create: { name: role.name, description: role.description },
        update: { description: role.description, isDeleted: false },
        select: { id: true },
      });
      await tx.admin_role_permission.deleteMany({ where: { roleId: row.id } });
      await tx.admin_role_permission.createMany({ data: permissionIds.map((permissionId) => ({ roleId: row.id, permissionId })) });
      return row;
    });
    roleIds.set(role.name, saved.id);
  }
  logger.info(`[seed] ${devAdmin.roles.length} developer role(s) upserted`);
  return roleIds;
}

async function seedDevStaff(roleIds: Map<string, string>): Promise<void> {
  const password = readPassword("SEED_DEV_STAFF_PASSWORD");
  if (!password) logger.warn("[seed] SEED_DEV_STAFF_PASSWORD not set - seeded staff can't sign in");
  const passwordHash = password ? await hashPassword(password) : null;

  const inviter = await prisma.admin_user.findFirst({
    where: { isDeleted: false, role: { isLocked: true } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });

  let created = 0;
  for (const person of devAdmin.staff) {
    const email = devEmailFor(person.name);
    const roleId = roleIds.get(person.role);
    if (!roleId) throw new Error(`Unknown role "${person.role}" in dev-admin.json`);
    if (await prisma.admin_user.findUnique({ where: { email }, select: { id: true } })) continue;

    const status = person.status as admin_user_status;
    const canSignIn = status !== "INVITED" && passwordHash !== null;
    await prisma.admin_user.create({
      data: {
        name: person.name,
        email,
        roleId,
        department: person.department as admin_department,
        status,
        jobTitle: person.jobTitle,
        passwordHash: canSignIn ? passwordHash : null,
        passwordChangedAt: canSignIn ? new Date() : null,
        invitedById: inviter?.id ?? null,
      },
      select: { id: true },
    });
    created += 1;
  }
  logger.info(`[seed] ${created} developer staff member(s) created`);
}

async function seedDevActivity(): Promise<void> {
  const ip = "127.0.0.1";
  const blockedEmail = "unknown.person@example.com";
  // The sample block marks this as done; real sign-ins in the tables don't count.
  if ((await prisma.admin_block_list.count({ where: { subjectValue: blockedEmail } })) > 0) {
    logger.info("[seed] sample sign-in activity already present - unchanged");
    return;
  }

  const staff = await prisma.admin_user.findMany({
    where: { isDeleted: false, status: "ACTIVE", email: { endsWith: `@${DEV_EMAIL_DOMAIN}` } },
    select: { id: true, name: true, email: true, role: { select: { name: true } } },
  });

  await prisma.$transaction([
    prisma.admin_login_attempt.createMany({
      data: [
        ...staff.map((person, i) => ({
          adminUserId: person.id,
          email: person.email,
          attemptType: "PASSWORD" as const,
          success: true,
          attemptNo: 1,
          ipAddress: ip,
          createdAt: minutesAgo(30 + i * 45),
        })),
        ...[1, 2, 3, 4, 5].map((attemptNo) => ({
          email: blockedEmail,
          attemptType: "PASSWORD" as const,
          success: false,
          failureReason: "INVALID_CREDENTIALS",
          attemptNo,
          causedBlock: attemptNo === 5,
          ipAddress: ip,
          createdAt: minutesAgo(20 - attemptNo),
        })),
      ],
    }),
    prisma.admin_block_list.create({
      data: {
        subjectType: "EMAIL",
        subjectValue: blockedEmail,
        reason: "PASSWORD_ATTEMPTS",
        failedCount: 5,
        blockedUntil: new Date(Date.now() + 30 * 60_000),
        createdAt: minutesAgo(15),
      },
    }),
    prisma.admin_audit_log.createMany({
      data: [
        ...staff.map((person, i) => ({
          actorId: person.id,
          actorName: person.name,
          actorRole: person.role.name,
          category: "SIGN_IN" as const,
          action: "Signed in",
          ipAddress: ip,
          createdAt: minutesAgo(30 + i * 45),
        })),
        {
          actorName: "System",
          actorRole: "",
          category: "SIGN_IN" as const,
          action: "Blocked after 5 failed attempts",
          targetType: "EMAIL",
          targetLabel: blockedEmail,
          failed: true,
          ipAddress: ip,
          createdAt: minutesAgo(15),
        },
      ],
    }),
  ]);
  logger.info("[seed] sample sign-in attempts, one block and audit entries added");
}

// ---------------------------------------------------------------- integrations

interface SeedConnection {
  provider: string;
  name: string;
  isActive?: boolean;
  mode?: "test" | "live";
  /** Every field, credentials included; the provider's catalog says which are secrets. */
  values?: Record<string, unknown>;
}

const INTEGRATIONS_DIR = path.join(SEED_DATA_DIR, "integrations");
const shortPath = (file: string) => path.relative(process.cwd(), file);

/**
 * Connections from seed-data/integrations/<NODE_ENV>.json (git-ignored, credentials included). No
 * file: a warning, nothing seeded. New ones are saved unchecked (Verify in the portal); existing ones stay.
 */
async function seedIntegrations(): Promise<boolean> {
  const file = path.join(INTEGRATIONS_DIR, `${NODE_ENV}.json`);
  if (!existsSync(file)) {
    logger.warn(`[seed] integrations not seeded: ${shortPath(file)} not found. It holds the credentials and is not in git.`);
    return false;
  }

  const { connections } = JSON.parse(readFileSync(file, "utf8")) as { connections: SeedConnection[] };
  let created = 0;

  for (const c of connections) {
    const entry = INTEGRATION_PROVIDERS.find((p) => p.code === c.provider);
    if (!entry) throw new Error(`${shortPath(file)}: unknown provider "${c.provider}"`);

    const existing = await prisma.sys_integration.findFirst({ where: { provider: c.provider, name: c.name }, select: { id: true } });
    if (existing) {
      logger.info(`[seed] integration "${c.name}" already exists - unchanged`);
      continue;
    }

    const now = new Date().toISOString();
    const settings: StoredSettings = { values: {}, secrets: {} };
    for (const [key, raw] of Object.entries(c.values ?? {})) {
      const field = entry.fields.find((f) => f.key === key);
      if (!field) throw new Error(`"${c.name}": ${entry.name} has no field "${key}"`);
      // A service account key can be pasted as JSON; an empty object counts as missing.
      const value = typeof raw === "string" ? raw.trim() : raw && typeof raw === "object" && Object.keys(raw).length ? JSON.stringify(raw) : "";
      if (!value) continue;
      if (field.kind === "file") settings.values[key] = `${key}.json`;
      if (isSecretKind(field.kind)) settings.secrets[key] = { value, updatedAt: now };
      else settings.values[key] = value;
    }

    const missing = entry.fields.filter((f) => !f.optional && !(isSecretKind(f.kind) ? settings.secrets[f.key] : settings.values[f.key])).map((f) => f.key);
    if (missing.length) {
      logger.warn(`[seed] integration "${c.name}" skipped: ${missing.join(", ")} empty in ${shortPath(file)}`);
      continue;
    }

    const mode = entry.hasMode && c.mode ? (c.mode.toUpperCase() as sys_integration_mode) : null;
    const isActive = c.isActive ?? true;
    // Not checked here: one unreachable provider took ~10 s and timed out the dashboard's seed request.
    await prisma.sys_integration.create({
      data: {
        service: entry.service,
        provider: entry.code,
        name: c.name,
        settings: settings as unknown as Prisma.InputJsonValue,
        mode,
        isActive,
        status: "NOT_CONNECTED",
      },
      select: { id: true },
    });
    created += 1;
    logger.info(`[seed] integration "${c.name}" created - press Verify on the Integrations page to use it`);
  }

  return created > 0;
}

// ---------------------------------------------------------------- email templates

interface SeedTemplate {
  name: string;
  status?: "active" | "draft";
  subject: string;
  preheader?: string;
  body: string;
  /** false: body is the whole email. Default true. */
  useLayout?: boolean;
}

/** Templates from seed-data/email-templates/<NODE_ENV>.json. No file: a warning. Existing ones stay. */
async function seedEmailTemplates(): Promise<boolean> {
  const file = path.join(SEED_DATA_DIR, "email-templates", `${NODE_ENV}.json`);
  if (!existsSync(file)) {
    logger.warn(`[seed] email templates not seeded: ${shortPath(file)} not found`);
    return false;
  }

  const { templates } = JSON.parse(readFileSync(file, "utf8")) as { templates: SeedTemplate[] };
  let created = 0;
  for (const t of templates) {
    if (!(t.name in EMAIL_TEMPLATES)) throw new Error(`${shortPath(file)}: "${t.name}" is not in EMAIL_TEMPLATES`);
    const name = t.name as EmailTemplateName;
    if (await prisma.content_email_template.findUnique({ where: { name }, select: { id: true } })) {
      logger.info(`[seed] email template "${name}" already exists - unchanged`);
      continue;
    }
    const content = { subject: t.subject.trim(), preheader: (t.preheader ?? "").trim(), body: t.body.trim(), useLayout: t.useLayout ?? true };
    try {
      renderTemplate(name, content);
    } catch (error) {
      throw new Error(`${shortPath(file)}: "${name}" - ${error instanceof Error ? error.message : String(error)}`);
    }
    await prisma.content_email_template.create({ data: { name, ...content, status: t.status === "draft" ? "DRAFT" : "ACTIVE" }, select: { id: true } });
    created += 1;
    logger.info(`[seed] email template "${name}" created`);
  }
  return created > 0;
}

const RUN_FROM_CLI = require.main === module;

/** The running API reads integrations and active templates from Redis, so rewrite what changed. */
async function refreshRedisCopies(integrations: boolean, templates: boolean): Promise<void> {
  if (!integrations && !templates) return;
  // Inside the API the connection is the app's own: never open or close it here.
  if (RUN_FROM_CLI) await connectRedis();
  if (integrations) await refreshIntegrations();
  if (templates) await refreshEmailTemplates();
  if (RUN_FROM_CLI) await disconnectRedis();
}

// ---------------------------------------------------------------- run

/** npm run db:admin: just enough to sign in to the admin portal. */
export async function seedSuperAdmin(): Promise<SuperAdminAccount | null> {
  await seedAdminPermissions();
  return seedPlatformAdmin();
}

/** The services on System > API health. Their names and order come from the code on every run. */
async function seedHealthServices(): Promise<void> {
  for (const [sortOrder, { key, name, target, icon }] of HEALTH_SERVICES.entries()) {
    const data = { name, target, icon, sortOrder };
    await prisma.sys_service.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
  logger.info(`[seed] ${HEALTH_SERVICES.length} health service(s) upserted`);
}

export async function runSeed(adminOnly = false): Promise<void> {
  await seedSuperAdmin();
  await seedHealthServices();
  await refreshRedisCopies(await seedIntegrations(), await seedEmailTemplates());
  if (adminOnly) return;

  if (!IS_DEV) {
    logger.info(`[seed] developer data skipped (NODE_ENV is ${NODE_ENV})`);
    return;
  }
  await seedDevStaff(await seedDevRoles());
  await seedDevActivity();
}

function logSignIn(account: SuperAdminAccount | null): void {
  if (!account) return;
  const password = account.devPassword ?? (account.created ? "the value of SEED_PLATFORM_ADMIN_PASSWORD" : "unchanged (account already existed)");
  logger.info(
    [
      "[seed] super admin sign-in",
      `  id:       ${account.id}`,
      `  email:    ${account.email}`,
      `  password: ${password}`,
      "  Next: sign in to the admin portal and run the seeder (POST /superAdmin/seed).",
    ].join("\n")
  );
}

async function main(): Promise<void> {
  if (process.argv.includes("--super-admin")) return logSignIn(await seedSuperAdmin());
  await runSeed(process.argv.includes("--admin-only"));
}

if (RUN_FROM_CLI) {
  main()
    .catch((error) => {
      logger.error("[seed] failed", { error });
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

// Run: npx ts-node --transpile-only src/db/seed.ts
// add --admin-only for admin basics only, --super-admin for the sign-in account only
