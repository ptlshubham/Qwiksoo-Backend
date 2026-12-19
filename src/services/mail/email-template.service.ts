// EDIT TO: register an email (one entry in EMAIL_TEMPLATES) or change the shared layout.
// The registry says which emails exist and their variables; the content is only in the database,
// written by an admin. App code sends with queueTemplateEmail(name, to, vars) (email-queue.service.ts), never sendMail.
import prisma from "../../config/dbPrisma";
import { env } from "../../config/env";
import { ApiError, ValidationError } from "../../utils/api-errors";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";
import { sendMail, type MailResult } from "./mail.service";

export type TemplateGroup = "account" | "tasks" | "payments" | "staff";

export interface TemplateVariable {
  label: string;
  /** Used in the preview and test emails. */
  example: string;
  /** The subject or body must use it. */
  required?: boolean;
  /** A link: must be http(s). */
  url?: boolean;
}

export interface TemplateEntry {
  label: string;
  group: TemplateGroup;
  sentWhen: string;
  variables: Record<string, TemplateVariable>;
}

export interface TemplateContent {
  subject: string;
  preheader: string;
  body: string;
  /** false: the body is the whole email (custom layout). */
  useLayout: boolean;
}

export interface RenderedEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

export const TEMPLATE_GROUPS: { id: TemplateGroup; label: string; description: string }[] = [
  { id: "account", label: "Account", description: "Sign-up, verification and password emails" },
  { id: "tasks", label: "Tasks", description: "Sent as a task moves through review, offers and completion" },
  { id: "payments", label: "Payments", description: "Receipts for posters and payouts for taskers" },
  { id: "staff", label: "Staff", description: "Emails to the Qwiksoo team" },
];

/** Every email the app can send. The key is the template's unique name. */
export const EMAIL_TEMPLATES = {
  "admin-reset-code": {
    label: "Staff password reset code",
    group: "staff",
    sentWhen: "When a staff member asks to reset their admin portal password",
    variables: {
      name: { label: "Name", example: "Ravi Kumar", required: true },
      code: { label: "Reset code", example: "482913", required: true },
      minutes: { label: "Minutes the code works", example: "10" },
    },
  },
  "admin-invite": {
    label: "Staff invite",
    group: "staff",
    sentWhen: "When an admin adds a new employee or sends the invite again",
    variables: {
      name: { label: "Name", example: "Ravi Kumar", required: true },
      invite_link: { label: "Invite link", example: "https://admin.qwiksoo.com/accept-invite?token=example", required: true, url: true },
      days: { label: "Days the link works", example: "7" },
    },
  },
} as const satisfies Record<string, TemplateEntry>;

export type EmailTemplateName = keyof typeof EMAIL_TEMPLATES;
export type TemplateVars<N extends EmailTemplateName> = Record<keyof (typeof EMAIL_TEMPLATES)[N]["variables"], string>;

export const TEMPLATE_NAMES = Object.keys(EMAIL_TEMPLATES) as [EmailTemplateName, ...EmailTemplateName[]];

const CACHE_KEY = "email-templates:active";
const PLACEHOLDER = /{{\s*([a-zA-Z0-9_]+)\s*}}/g;
const ANY_BRACES = /{{[^}]*}}/g;
const UNSAFE = [/<\s*(script|iframe|object|embed|form|input|link|base)\b/i, /<\s*meta[^>]*http-equiv/i, /\son[a-z]+\s*=/i, /javascript\s*:/i];
const BUTTON_STYLE =
  "display:inline-block;padding:12px 22px;border-radius:10px;background:#5b3df5;color:#ffffff;font-weight:600;text-decoration:none";

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

type ActiveMap = Partial<Record<EmailTemplateName, TemplateContent>>;

/** Checks the content against the registry, then fills it in. Throws a ValidationError naming the field. */
export function renderTemplate(name: EmailTemplateName, content: TemplateContent, vars?: Partial<Record<string, string>>): RenderedEmail {
  const entry: TemplateEntry = EMAIL_TEMPLATES[name];
  const fields = { subject: content.subject, preheader: content.preheader, body: content.body } as const;

  for (const [field, text] of Object.entries(fields)) {
    for (const match of text.match(ANY_BRACES) ?? []) {
      const key = /^{{\s*([a-zA-Z0-9_]+)\s*}}$/.exec(match)?.[1];
      if (!key) throw new ValidationError(`${match} isn't a variable. Write variables as {{name}}.`, field);
      if (!entry.variables[key]) throw new ValidationError(`{{${key}}} isn't available in this email. Use one of the variables listed.`, field);
    }
  }
  const used = `${content.subject} ${content.body}`;
  const missing = Object.entries(entry.variables).filter(([key, v]) => v.required && !new RegExp(`{{\\s*${key}\\s*}}`).test(used));
  if (missing.length) throw new ValidationError(`This email has to use ${missing.map(([key]) => `{{${key}}}`).join(" and ")}.`, "body");
  if (UNSAFE.some((re) => re.test(content.body))) throw new ValidationError("Scripts, forms, embeds, redirects and on… attributes aren't allowed in an email.", "body");

  const values: Record<string, string> = {};
  for (const [key, v] of Object.entries(entry.variables)) {
    const value = vars?.[key] ?? v.example;
    if (v.url && !/^https?:\/\//i.test(value)) throw new ApiError(500, "Email link is not http(s)", "EMAIL_BAD_LINK");
    values[key] = value;
  }

  const fill = (text: string, html: boolean) => text.replace(PLACEHOLDER, (_m, key: string) => (html ? escapeHtml(values[key] ?? "") : (values[key] ?? "")));
  const subject = fill(content.subject, false).replace(/[\r\n]+/g, " ").trim();
  const preheader = fill(content.preheader, false).trim();
  const body = fill(content.body, true).replace(/<a(\s[^>]*?)class="button"/gi, `<a$1class="button" style="${BUTTON_STYLE}"`);
  return { subject, preheader, html: content.useLayout ? layout(body, preheader) : customLayout(body, preheader), text: toText(body) };
}

/** The active content. Not created or a draft: logged and null in development, 503 elsewhere. */
export async function activeTemplate(name: EmailTemplateName): Promise<TemplateContent | null> {
  const active = (await redisService.get<ActiveMap>(CACHE_KEY)) ?? (await refreshEmailTemplates());
  const content = active[name];
  if (!content) {
    if (env.NODE_ENV === "development") {
      logger.warn(`[mail] "${name}" email not sent: the template isn't created or active yet`);
      return null;
    }
    throw new ApiError(503, `The ${EMAIL_TEMPLATES[name].label.toLowerCase()} email isn't set up yet. Please try again later.`, "EMAIL_TEMPLATE_MISSING");
  }
  return content;
}

/** Sends now and waits for the mail server. The worker calls it; app code uses queueTemplateEmail. */
export async function sendTemplateEmail<N extends EmailTemplateName>(name: N, to: string, vars: TemplateVars<N>): Promise<MailResult> {
  const content = await activeTemplate(name);
  if (!content) return { delivered: false, messageId: null };
  const email = renderTemplate(name, content, vars);
  return sendMail({ to, subject: email.subject, html: email.html, text: email.text });
}

/** Stores the active templates in Redis with no expiry. Call after every write and at start. */
export async function refreshEmailTemplates(): Promise<ActiveMap> {
  const rows = await prisma.content_email_template.findMany({
    where: { status: "ACTIVE", name: { in: TEMPLATE_NAMES } },
    select: { name: true, subject: true, preheader: true, body: true, useLayout: true },
  });
  const active: ActiveMap = {};
  for (const { name, ...content } of rows) active[name as EmailTemplateName] = content;
  await redisService.set(CACHE_KEY, active);
  return active;
}

function layout(body: string, preheader: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Qwiksoo</title></head>
<body style="margin:0;padding:0;background:#f5f4fa;font-family:Arial,Helvetica,sans-serif;color:#2b2840">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f4fa;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e6e4ef;border-radius:12px">
<tr><td style="padding:18px 24px;border-bottom:1px solid #e6e4ef;font-size:20px;font-weight:700;color:#5b3df5">Qwiksoo</td></tr>
<tr><td style="padding:24px;font-size:15px;line-height:1.6">${body}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e6e4ef;background:#faf9fd;font-size:12px;line-height:1.5;color:#77738c">You're getting this email because you have a Qwiksoo account.<br>Qwiksoo Technologies Pvt Ltd, Bengaluru</td></tr>
</table></td></tr></table></body></html>`;
}

/** The admin's own HTML. The preheader goes in as hidden text at the top of <body>. */
function customLayout(body: string, preheader: string): string {
  const hidden = preheader ? `<span style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</span>` : "";
  if (!hidden) return body;
  return /<body[^>]*>/i.test(body) ? body.replace(/<body[^>]*>/i, (tag) => tag + hidden) : hidden + body;
}

function toText(html: string): string {
  return html
    .replace(/<(head|style|title)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[1-6]|li|div|tr)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
