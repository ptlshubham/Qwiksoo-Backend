import type { Prisma, sys_integration_mode } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import {
  INTEGRATION_PROVIDERS,
  INTEGRATION_SERVICES,
  checkIntegration,
  getActiveIntegration,
  isSecretKind,
  readSettings,
  refreshIntegrations,
  type ProviderEntry,
  type StoredSettings,
  type Values,
} from "../../../../services/integrations/integration.service";
import { sendMail } from "../../../../services/mail/mail.service";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { BusinessLogicError, NotFoundError, ValidationError } from "../../../../utils/api-errors";

// Every provider's fields and checks are in services/integrations/integration.service.ts.

export interface SaveInput {
  name?: string;
  values: Values;
  secrets: Values;
  mode?: "test" | "live";
}

export interface CreateInput extends SaveInput {
  provider: string;
  isActive?: boolean;
}

const ROW_SELECT = {
  id: true,
  service: true,
  provider: true,
  name: true,
  settings: true,
  mode: true,
  isActive: true,
  status: true,
  lastError: true,
  lastVerifiedAt: true,
  activatedAt: true,
  updatedAt: true,
  updatedBy: { select: { id: true, name: true } },
} satisfies Prisma.sys_integrationSelect;

type Row = Prisma.sys_integrationGetPayload<{ select: typeof ROW_SELECT }>;

function providerEntry(code: string): ProviderEntry {
  const entry = INTEGRATION_PROVIDERS.find((p) => p.code === code);
  if (!entry) throw new ValidationError("Unknown provider", "provider");
  return entry;
}

async function findRow(id: string) {
  const row = await prisma.sys_integration.findUnique({ where: { id }, select: ROW_SELECT });
  const entry = row && INTEGRATION_PROVIDERS.find((p) => p.code === row.provider);
  if (!row || !entry) throw new NotFoundError("Integration not found");
  return { row, entry };
}

/** What the portal gets. Secrets only as "set" and their last 4. */
function present(entry: ProviderEntry, row: Row, inUseId: string | null) {
  const settings = readSettings(row.settings);
  const secrets: Record<string, { set: boolean; last4: string; updatedAt: string | null }> = {};
  const last4: Values = {};
  const values: Values = {};

  for (const f of entry.fields) {
    if (isSecretKind(f.kind)) {
      const stored = settings.secrets[f.key];
      const tail = stored && f.kind === "secret" ? stored.value.slice(-4) : "";
      secrets[f.key] = { set: Boolean(stored?.value), last4: tail, updatedAt: stored?.updatedAt ?? null };
      last4[f.key] = tail;
      // A file shows its name, never its content.
      if (f.kind === "file" && settings.values[f.key]) values[f.key] = settings.values[f.key];
    } else if (settings.values[f.key] !== undefined) {
      values[f.key] = settings.values[f.key];
    }
  }

  const mode = row.mode ? row.mode.toLowerCase() : null;
  return {
    id: row.id,
    service: row.service,
    provider: row.provider,
    name: row.name,
    isActive: row.isActive,
    inUse: row.id === inUseId,
    status: row.status.toLowerCase(),
    error: row.lastError,
    lastVerifiedAt: row.lastVerifiedAt,
    activatedAt: row.activatedAt,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy?.name ?? null,
    values,
    secrets,
    ...(entry.hasMode ? { mode } : {}),
    summary: row.status === "NOT_CONNECTED" ? null : entry.summary(values, last4, mode),
  };
}

async function getIntegration(id: string) {
  const { row, entry } = await findRow(id);
  const inUse = await getActiveIntegration(entry.service);
  return present(entry, row, inUse?.id ?? null);
}

/** Checks each value against the provider's fields: known key, right kind, pattern. */
function checkInput(entry: ProviderEntry, input: SaveInput): void {
  for (const [key, value] of Object.entries(input.values)) {
    const field = entry.fields.find((f) => f.key === key);
    if (!field || (isSecretKind(field.kind) && field.kind !== "file")) throw new ValidationError(`Unknown setting: ${key}`, key);
    if (!value) continue;
    if (field.pattern && !new RegExp(field.pattern).test(value)) throw new ValidationError(field.patternMessage ?? `Check the ${field.label.toLowerCase()}.`, key);
    if (field.kind === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new ValidationError("Enter a valid email address.", key);
    if (field.kind === "select" && !field.options?.some((o) => o.value === value)) throw new ValidationError(`Choose a ${field.label.toLowerCase()} from the list.`, key);
  }
  for (const key of Object.keys(input.secrets)) {
    const field = entry.fields.find((f) => f.key === key);
    if (!field || !isSecretKind(field.kind)) throw new ValidationError(`Unknown secret: ${key}`, key);
  }
  if (entry.hasMode && input.mode === undefined) throw new ValidationError("Choose test or live mode.", "mode");
}

/** Values replace what's there; secrets only when a new one was typed (an empty field keeps the old one). */
function merge(settings: StoredSettings, input: SaveInput): StoredSettings {
  const now = new Date().toISOString();
  const values: Values = { ...settings.values };
  for (const [key, value] of Object.entries(input.values)) {
    if (value) values[key] = value;
    else delete values[key];
  }
  const secrets = { ...settings.secrets };
  for (const [key, value] of Object.entries(input.secrets)) {
    if (value) secrets[key] = { value, updatedAt: now };
  }
  return { values, secrets };
}

/** Runs the provider check. A connection that is on and passes becomes the one in use (latest wins). */
async function checked(entry: ProviderEntry, settings: StoredSettings, mode: sys_integration_mode | null, isActive: boolean) {
  const { status, error } = await checkIntegration(entry, settings, mode);
  const now = new Date();
  return {
    status,
    lastError: error,
    lastVerifiedAt: status === "NOT_CONNECTED" ? null : now,
    ...(isActive && status === "CONNECTED" ? { activatedAt: now } : {}),
  };
}

const toMode = (mode: SaveInput["mode"]) => (mode ? (mode.toUpperCase() as sys_integration_mode) : null);

// ---------------------------------------------------------------- reads

export async function listIntegrations() {
  const [rows, inUse] = await Promise.all([
    prisma.sys_integration.findMany({ select: ROW_SELECT, orderBy: { createdAt: "asc" } }),
    Promise.all(INTEGRATION_SERVICES.map((s) => getActiveIntegration(s.id))),
  ]);
  const inUseIds = new Set(inUse.map((a) => a?.id).filter(Boolean));

  return {
    services: INTEGRATION_SERVICES.map((s, i) => ({ ...s, inUseId: inUse[i]?.id ?? null })),
    providers: INTEGRATION_PROVIDERS.map(({ code, service, name, description, icon, fields, hasMode }) => ({ code, service, name, description, icon, fields, hasMode: Boolean(hasMode) })),
    items: rows.flatMap((row) => {
      const entry = INTEGRATION_PROVIDERS.find((p) => p.code === row.provider);
      return entry ? [present(entry, row, inUseIds.has(row.id) ? row.id : null)] : [];
    }),
  };
}

// ---------------------------------------------------------------- writes

export async function createIntegration(input: CreateInput, actor: PlatformUser, meta: SessionMeta) {
  const entry = providerEntry(input.provider);
  checkInput(entry, input);

  const settings = merge({ values: {}, secrets: {} }, input);
  const mode = entry.hasMode ? toMode(input.mode) : null;
  const isActive = input.isActive ?? true;
  const check = await checked(entry, settings, mode, isActive);
  const name = input.name || entry.name;

  const id = await prisma.$transaction(async (tx) => {
    const row = await tx.sys_integration.create({
      data: { service: entry.service, provider: entry.code, name, settings: settings as unknown as Prisma.InputJsonValue, mode, isActive, ...check, updatedById: actor.id },
      select: { id: true },
    });
    await writeAuditLog({ actor, category: "SETTINGS", action: `Added ${entry.name} integration`, targetType: "sys_integration", targetId: row.id, targetLabel: name, metadata: { provider: entry.code, isActive }, meta }, tx);
    return row.id;
  });
  await refreshIntegrations();
  return getIntegration(id);
}

export async function updateIntegration(id: string, input: SaveInput, actor: PlatformUser, meta: SessionMeta) {
  const { row, entry } = await findRow(id);
  checkInput(entry, input);

  const settings = merge(readSettings(row.settings), input);
  const mode = entry.hasMode ? toMode(input.mode) : null;
  const check = await checked(entry, settings, mode, row.isActive);
  const name = input.name || row.name;

  await prisma.$transaction(async (tx) => {
    await tx.sys_integration.update({ where: { id }, data: { name, settings: settings as unknown as Prisma.InputJsonValue, mode, ...check, updatedById: actor.id }, select: { id: true } });
    await writeAuditLog(
      {
        actor,
        category: "SETTINGS",
        action: `Saved ${entry.name} settings`,
        targetType: "sys_integration",
        targetId: id,
        targetLabel: name,
        failed: check.status === "ERROR",
        metadata: { fields: Object.keys(input.values), secretsReplaced: Object.keys(input.secrets).filter((k) => input.secrets[k]) },
        meta,
      },
      tx
    );
  });
  await refreshIntegrations();
  return getIntegration(id);
}

/** A copy with the same provider and settings, switched off. */
export async function cloneIntegration(id: string, name: string | undefined, actor: PlatformUser, meta: SessionMeta) {
  const { row, entry } = await findRow(id);
  const cloneName = name || `${row.name} (copy)`.slice(0, 80);

  const cloneId = await prisma.$transaction(async (tx) => {
    const clone = await tx.sys_integration.create({
      data: {
        service: row.service,
        provider: row.provider,
        name: cloneName,
        settings: row.settings as Prisma.InputJsonValue,
        mode: row.mode,
        isActive: false,
        status: row.status,
        lastError: row.lastError,
        lastVerifiedAt: row.lastVerifiedAt,
        updatedById: actor.id,
      },
      select: { id: true },
    });
    await writeAuditLog({ actor, category: "SETTINGS", action: `Cloned ${entry.name} integration`, targetType: "sys_integration", targetId: clone.id, targetLabel: cloneName, metadata: { from: id }, meta }, tx);
    return clone.id;
  });
  return getIntegration(cloneId);
}

/** Switching on runs the check; if it passes, this one is in use from now. */
export async function setIntegrationActive(id: string, isActive: boolean, actor: PlatformUser, meta: SessionMeta) {
  const { row, entry } = await findRow(id);
  const check = isActive ? await checked(entry, readSettings(row.settings), row.mode, true) : {};

  await prisma.$transaction(async (tx) => {
    await tx.sys_integration.update({ where: { id }, data: { isActive, ...check, updatedById: actor.id }, select: { id: true } });
    await writeAuditLog({ actor, category: "SETTINGS", action: `Switched ${isActive ? "on" : "off"} ${row.name}`, targetType: "sys_integration", targetId: id, targetLabel: row.name, meta }, tx);
  });
  await refreshIntegrations();
  return getIntegration(id);
}

/** Calls the provider with the saved settings. Doesn't change which one is in use, unless none was. */
export async function verifyIntegration(id: string, actor: PlatformUser, meta: SessionMeta) {
  const { row, entry } = await findRow(id);
  const { activatedAt, ...check } = await checked(entry, readSettings(row.settings), row.mode, row.isActive);
  const keepsOrder = row.activatedAt ? {} : { activatedAt };

  await prisma.sys_integration.update({ where: { id }, data: { ...check, ...keepsOrder }, select: { id: true } });
  await writeAuditLog({ actor, category: "SETTINGS", action: `Checked ${row.name}`, targetType: "sys_integration", targetId: id, targetLabel: row.name, failed: check.status !== "CONNECTED", meta });
  await refreshIntegrations();

  const ok = check.status === "CONNECTED";
  return {
    ok,
    message: ok ? `${entry.name} accepted the saved settings.` : (check.lastError ?? "Nothing is saved yet. Add the settings and save them first."),
    checkedAt: check.lastVerifiedAt ?? new Date(),
    integration: await getIntegration(id),
  };
}

/** The real value of one secret. Recorded in the audit log. */
export async function revealSecret(id: string, key: string, actor: PlatformUser, meta: SessionMeta): Promise<string> {
  const { row, entry } = await findRow(id);
  const field = entry.fields.find((f) => f.key === key && f.kind === "secret");
  const value = field && readSettings(row.settings).secrets[key]?.value;
  if (!field || !value) throw new NotFoundError("Secret not found");

  await writeAuditLog({ actor, category: "ACCESS", action: `Revealed ${row.name} ${field.label.toLowerCase()}`, targetType: "sys_integration", targetId: id, targetLabel: row.name, meta });
  return value;
}

export async function deleteIntegration(id: string, actor: PlatformUser, meta: SessionMeta) {
  const { row, entry } = await findRow(id);
  await prisma.$transaction(async (tx) => {
    await tx.sys_integration.delete({ where: { id }, select: { id: true } });
    await writeAuditLog({ actor, category: "SETTINGS", action: `Deleted ${entry.name} integration`, targetType: "sys_integration", targetId: id, targetLabel: row.name, meta }, tx);
  });
  await refreshIntegrations();
}

/** Sends a test email through this SMTP connection, whether or not it is the one in use. */
export async function sendTestEmail(id: string, to: string, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  const { row } = await findRow(id);
  if (row.provider !== "smtp") throw new BusinessLogicError("Test emails go through an SMTP integration.");
  const settings = readSettings(row.settings);
  const secrets = Object.fromEntries(Object.entries(settings.secrets).map(([key, s]) => [key, s.value]));

  await sendMail({
    to,
    connection: { values: settings.values, secrets },
    subject: "Qwiksoo test email",
    html: `<p>This is a test email from the Qwiksoo admin console. The SMTP settings work.</p>`,
    text: `This is a test email from the Qwiksoo admin console. The SMTP settings work.`,
  }).catch(() => {
    throw new BusinessLogicError("The SMTP server didn't accept the test email. Check the host, port, username and password.");
  });
  await writeAuditLog({ actor, category: "SETTINGS", action: `Sent a test email through ${row.name}`, targetType: "sys_integration", targetId: id, targetLabel: row.name, meta });
}
