import type { Prisma } from "@prisma/client";
import prisma from "../../../../config/dbPrisma";
import {
  EMAIL_TEMPLATES,
  TEMPLATE_GROUPS,
  TEMPLATE_NAMES,
  refreshEmailTemplates,
  renderTemplate,
  type EmailTemplateName,
  type TemplateContent,
  type TemplateEntry,
} from "../../../../services/mail/email-template.service";
import { sendMail } from "../../../../services/mail/mail.service";
import { writeAuditLog } from "../../../../services/platform-auth/admin-auth.service";
import type { PlatformUser, SessionMeta } from "../../../../utils/request-context";
import { BusinessLogicError, NotFoundError } from "../../../../utils/api-errors";

// Which emails exist and their variables: services/mail/email-template.service.ts.

export type TemplateStatus = "active" | "draft";

export interface SaveInput extends TemplateContent {
  status: TemplateStatus;
}

const ROW_SELECT = {
  name: true,
  subject: true,
  preheader: true,
  body: true,
  useLayout: true,
  status: true,
  updatedAt: true,
  updatedBy: { select: { id: true, name: true } },
} satisfies Prisma.content_email_templateSelect;

type Row = Prisma.content_email_templateGetPayload<{ select: typeof ROW_SELECT }>;

function present(name: EmailTemplateName, row: Row | null) {
  const entry: TemplateEntry = EMAIL_TEMPLATES[name];
  return {
    name,
    label: entry.label,
    group: entry.group,
    sentWhen: entry.sentWhen,
    variables: Object.entries(entry.variables).map(([key, v]) => ({ key, label: v.label, example: v.example, required: Boolean(v.required) })),
    status: row ? (row.status === "ACTIVE" ? "active" : "draft") : "not_created",
    subject: row?.subject ?? "",
    preheader: row?.preheader ?? "",
    body: row?.body ?? "",
    useLayout: row?.useLayout ?? true,
    updatedAt: row?.updatedAt ?? null,
    updatedBy: row?.updatedBy ?? null,
  };
}

const findRow = (name: EmailTemplateName) => prisma.content_email_template.findUnique({ where: { name }, select: ROW_SELECT });

export async function listEmailTemplates() {
  const rows = await prisma.content_email_template.findMany({ where: { name: { in: TEMPLATE_NAMES } }, select: ROW_SELECT });
  const byName = new Map(rows.map((r) => [r.name, r]));
  return { groups: TEMPLATE_GROUPS, items: TEMPLATE_NAMES.map((name) => present(name, byName.get(name) ?? null)) };
}

export async function getEmailTemplate(name: EmailTemplateName) {
  return present(name, await findRow(name));
}

export async function saveEmailTemplate(name: EmailTemplateName, input: SaveInput, actor: PlatformUser, meta: SessionMeta) {
  renderTemplate(name, input);
  const existing = await findRow(name);
  const data = { subject: input.subject, preheader: input.preheader, body: input.body, useLayout: input.useLayout, status: input.status === "active" ? ("ACTIVE" as const) : ("DRAFT" as const), updatedById: actor.id };

  await prisma.$transaction(async (tx) => {
    await tx.content_email_template.upsert({ where: { name }, create: { name, ...data }, update: data, select: { id: true } });
    await writeAuditLog(
      {
        actor,
        category: "SETTINGS",
        action: `${existing ? "Saved" : "Created"} the ${EMAIL_TEMPLATES[name].label} email template`,
        targetType: "content_email_template",
        targetLabel: name,
        metadata: { status: input.status },
        meta,
      },
      tx
    );
  });
  await refreshEmailTemplates();
  return getEmailTemplate(name);
}

export async function setEmailTemplateStatus(name: EmailTemplateName, status: TemplateStatus, actor: PlatformUser, meta: SessionMeta) {
  const row = await findRow(name);
  if (!row) throw new NotFoundError("Create this email template first.");
  // The registry may have changed since it was saved.
  if (status === "active") renderTemplate(name, row);

  await prisma.$transaction(async (tx) => {
    await tx.content_email_template.update({ where: { name }, data: { status: status === "active" ? "ACTIVE" : "DRAFT", updatedById: actor.id }, select: { id: true } });
    await writeAuditLog(
      { actor, category: "SETTINGS", action: `${status === "active" ? "Turned on" : "Turned off"} the ${EMAIL_TEMPLATES[name].label} email`, targetType: "content_email_template", targetLabel: name, meta },
      tx
    );
  });
  await refreshEmailTemplates();
  return getEmailTemplate(name);
}

export function previewEmailTemplate(name: EmailTemplateName, content: TemplateContent) {
  return renderTemplate(name, content);
}

/** Sends the given (maybe unsaved) content, filled with example values, to one address. */
export async function sendTestEmailTemplate(name: EmailTemplateName, content: TemplateContent, to: string, actor: PlatformUser, meta: SessionMeta): Promise<void> {
  const email = renderTemplate(name, content);
  const result = await sendMail({ to, subject: `[Test] ${email.subject}`, html: email.html, text: email.text }).catch(() => {
    throw new BusinessLogicError("The email server didn't accept the test email. Check the email integration.");
  });
  if (!result.delivered) throw new BusinessLogicError("No email integration is in use, so the test email wasn't sent. Set one up in System › Integrations.");
  await writeAuditLog({ actor, category: "SETTINGS", action: `Sent a test of the ${EMAIL_TEMPLATES[name].label} email`, targetType: "content_email_template", targetLabel: name, metadata: { to }, meta });
}

export async function deleteEmailTemplate(name: EmailTemplateName, actor: PlatformUser, meta: SessionMeta) {
  if (!(await findRow(name))) throw new NotFoundError("This email template isn't created yet.");
  await prisma.$transaction(async (tx) => {
    await tx.content_email_template.delete({ where: { name }, select: { id: true } });
    await writeAuditLog({ actor, category: "SETTINGS", action: `Deleted the ${EMAIL_TEMPLATES[name].label} email template`, targetType: "content_email_template", targetLabel: name, meta }, tx);
  });
  await refreshEmailTemplates();
  return getEmailTemplate(name);
}
