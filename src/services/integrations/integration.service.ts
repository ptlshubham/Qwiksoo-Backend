// EDIT TO: add a provider (one catalog entry with its check) or change which connection is in use.
// App code reads the connection in use with getActiveIntegration(service), never the database.
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import type { Prisma, sys_integration_mode, sys_integration_status } from "@prisma/client";
import axios from "axios";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import prisma from "../../config/dbPrisma";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";

export type IntegrationServiceId = "payments" | "email" | "sms" | "storage" | "push";
export type FieldKind = "text" | "email" | "number" | "select" | "secret" | "file";
export type Values = Record<string, string>;

export interface IntegrationField {
  key: string;
  label: string;
  kind: FieldKind;
  placeholder?: string;
  helper?: string;
  optional?: boolean;
  options?: { value: string; label: string }[];
  pattern?: string;
  patternMessage?: string;
  /** Half a row in the form from the small breakpoint. */
  half?: boolean;
}

export interface ProviderEntry {
  code: string;
  service: IntegrationServiceId;
  name: string;
  description: string;
  icon: string;
  fields: IntegrationField[];
  /** Test or live keys (Razorpay). */
  hasMode?: boolean;
  /** One line shown in the list: the setting people look for first. */
  summary: (values: Values, last4: Values, mode: string | null) => string | null;
  /** A real call to the provider. Returns what is wrong, or null when it works. */
  check?: (values: Values, secrets: Values, mode: sys_integration_mode | null) => Promise<string | null>;
}

/** sys_integration.settings. A file field keeps its name in values and its content as a secret. */
export interface StoredSettings {
  values: Values;
  secrets: Record<string, { value: string; updatedAt: string }>;
}

/** The connection in use for a service, as app code gets it. */
export interface ActiveIntegration {
  id: string;
  provider: string;
  name: string;
  mode: sys_integration_mode | null;
  values: Values;
  secrets: Values;
}

type ActiveMap = Partial<Record<IntegrationServiceId, ActiveIntegration>>;

export const INTEGRATION_SERVICES: { id: IntegrationServiceId; label: string; description: string; consequence: string }[] = [
  { id: "payments", label: "Payments", description: "Wallet top-ups, task payments and tasker payouts.", consequence: "Wallet top-ups, payments and payouts stop." },
  { id: "email", label: "Email", description: "Sign-up codes, receipts and every email template.", consequence: "No emails go out, including sign-up codes." },
  { id: "sms", label: "SMS", description: "Phone verification codes and task alerts by SMS.", consequence: "Verification codes go by email only." },
  { id: "storage", label: "Storage", description: "Task photos, profile pictures and invoice PDFs.", consequence: "People can't upload photos or download invoices." },
  { id: "push", label: "Push notifications", description: "Notifications to the Android and iOS apps.", consequence: "Push notifications stop." },
];

const TIMEOUT_MS = 10_000;
const CACHE_KEY = "integrations:active";
const UNREACHABLE = (name: string) => `Couldn't reach ${name}. Try again in a minute.`;

const ENCRYPTION = [
  { value: "tls", label: "STARTTLS (port 587)" },
  { value: "ssl", label: "SSL/TLS (port 465)" },
  { value: "none", label: "None (not recommended)" },
];

// Logs the provider and the status only: an axios error carries the credentials in its config.
const checkFailed = (provider: string, detail: unknown) => logger.warn("[integrations] check failed", { provider, detail });

export const INTEGRATION_PROVIDERS: ProviderEntry[] = [
  {
    code: "razorpay",
    service: "payments",
    name: "Razorpay",
    description: "Payments, refunds and payouts through Razorpay.",
    icon: "card",
    hasMode: true,
    fields: [
      { key: "keyId", label: "Key ID", kind: "text", placeholder: "For example, rzp_live_1A2b3C4d5E6f7G", pattern: "^rzp_(test|live)_[A-Za-z0-9]{14}$", patternMessage: "Enter a key ID that starts with rzp_live_ or rzp_test_." },
      { key: "keySecret", label: "Key secret", kind: "secret" },
      { key: "webhookSecret", label: "Webhook secret", kind: "secret", helper: "The secret you set on the webhook in the Razorpay dashboard." },
    ],
    summary: (v, _s, mode) => (v.keyId ? `${mode === "live" ? "Live" : "Test"} · ${v.keyId.slice(0, 13)}…` : null),
    check: async (v, s, mode) => {
      if (mode && !v.keyId.startsWith(`rzp_${mode.toLowerCase()}_`)) {
        return `The key ID is for the other mode. ${mode === "LIVE" ? "Live" : "Test"} mode needs rzp_${mode.toLowerCase()}_ keys.`;
      }
      const res = await axios
        .get("https://api.razorpay.com/v1/payments", { params: { count: 1 }, auth: { username: v.keyId, password: s.keySecret }, timeout: TIMEOUT_MS, validateStatus: () => true })
        .catch(() => null);
      if (res?.status === 200) return null;
      checkFailed("razorpay", res?.status ?? "network");
      return res?.status === 401 ? "Razorpay didn't accept the key ID and key secret." : UNREACHABLE("Razorpay");
    },
  },
  {
    code: "smtp",
    service: "email",
    name: "SMTP email",
    description: "Any SMTP server, sent with Nodemailer.",
    icon: "mail-outline",
    fields: [
      { key: "host", label: "SMTP host", kind: "text", placeholder: "For example, smtp.sendgrid.net", half: true },
      { key: "port", label: "Port", kind: "number", placeholder: "587", pattern: "^\\d{2,5}$", patternMessage: "Enter a port number, for example 587.", half: true },
      { key: "username", label: "Username", kind: "text", half: true },
      { key: "encryption", label: "Encryption", kind: "select", options: ENCRYPTION, half: true },
      { key: "password", label: "Password", kind: "secret" },
      { key: "fromName", label: "From name", kind: "text", placeholder: "For example, Qwiksoo", half: true },
      { key: "fromEmail", label: "From email", kind: "email", placeholder: "For example, hello@qwiksoo.com", half: true },
    ],
    summary: (v) => (v.host ? `${v.host}:${v.port}` : null),
    check: async (v, s) => {
      const transport = nodemailer.createTransport({
        host: v.host,
        port: Number(v.port),
        secure: v.encryption === "ssl",
        auth: { user: v.username, pass: s.password },
        connectionTimeout: TIMEOUT_MS,
      });
      try {
        await transport.verify();
        return null;
      } catch (error) {
        const code = (error as { code?: string }).code;
        checkFailed("smtp", code);
        return code === "EAUTH" ? "The SMTP server didn't accept the username and password." : "Couldn't connect to the SMTP server. Check the host, port and encryption.";
      } finally {
        transport.close();
      }
    },
  },
  {
    code: "msg91",
    service: "sms",
    name: "MSG91",
    description: "Verification codes and alerts by SMS through MSG91.",
    icon: "message-square",
    fields: [
      { key: "authKey", label: "Auth key", kind: "secret", helper: "If the key has IP security on, allow this server's IP in MSG91." },
      { key: "senderId", label: "Sender ID", kind: "text", placeholder: "For example, QWKSOO", pattern: "^[A-Z]{6}$", patternMessage: "Enter 6 capital letters, for example QWKSOO.", half: true },
      { key: "dltEntityId", label: "DLT entity ID", kind: "text", pattern: "^\\d{19}$", patternMessage: "Enter the 19-digit entity ID from your DLT portal.", half: true },
      { key: "otpTemplateId", label: "OTP template ID", kind: "text", helper: "The approved DLT template for verification codes." },
    ],
    summary: (v) => (v.senderId ? `Sender ID ${v.senderId}` : null),
    check: async (_v, s) => {
      // Answers "201" (authentication failure) for a bad key. balance.php can't be used: it answers "0" for one.
      const res = await axios
        .get("https://control.msg91.com/api/validate.php", { params: { authkey: s.authKey }, timeout: TIMEOUT_MS, responseType: "text", validateStatus: () => true })
        .catch(() => null);
      if (!res) return UNREACHABLE("MSG91");
      const body = String(res.data).trim();
      if (res.status === 200 && body !== "201" && !/invalid|fail|error/i.test(body)) return null;
      checkFailed("msg91", res.status);
      return "MSG91 didn't accept the auth key. Check the key, and that this server's IP is allowed on it.";
    },
  },
  {
    code: "smsforyou",
    service: "sms",
    name: "SMSforyou",
    description: "Verification codes and alerts by SMS through SMSforyou.",
    icon: "message-square",
    fields: [
      {
        key: "apiUrl",
        label: "Send URL",
        kind: "text",
        placeholder: "https://…/send?key={apiKey}&sender={senderId}&to={mobile}&text={message}&template={templateId}",
        helper: "The send link from your SMSforyou panel. Put {mobile} and {message} where the number and text go; {apiKey}, {senderId} and {templateId} are filled in from below.",
        pattern: "^https://(?=.*\\{mobile\\})(?=.*\\{message\\}).+$",
        patternMessage: "Enter an https link that has {mobile} and {message} in it.",
      },
      { key: "apiKey", label: "API key", kind: "secret" },
      { key: "senderId", label: "Sender ID", kind: "text", placeholder: "For example, QWKSOO", pattern: "^[A-Z]{6}$", patternMessage: "Enter 6 capital letters, for example QWKSOO.", half: true },
      { key: "templateId", label: "DLT template ID", kind: "text", optional: true, half: true },
      {
        key: "otpMessage",
        label: "OTP message",
        kind: "text",
        placeholder: "Your Qwiksoo verification code is {code}. It works for 10 minutes.",
        helper: "Word for word as your DLT template was approved, with {code} where the code goes.",
        pattern: "^.*\\{code\\}.*$",
        patternMessage: "Put {code} where the code goes.",
      },
    ],
    summary: (v) => (v.senderId ? `Sender ID ${v.senderId}` : null),
    // No check call: SMSforyou has no endpoint that tests a key without sending an SMS.
  },
  {
    code: "r2",
    service: "storage",
    name: "Cloudflare R2",
    description: "Files in a private R2 bucket, shared through signed links.",
    icon: "database",
    fields: [
      { key: "accountId", label: "Account ID", kind: "text", pattern: "^[a-f0-9]{32}$", patternMessage: "Enter the 32-character account ID from the Cloudflare dashboard." },
      { key: "accessKeyId", label: "Access key ID", kind: "text", pattern: "^[A-Za-z0-9]{20,64}$", patternMessage: "Enter the access key ID from R2 › Manage API tokens.", half: true },
      { key: "secretAccessKey", label: "Secret access key", kind: "secret", half: true },
      { key: "bucket", label: "Bucket", kind: "text", pattern: "^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", patternMessage: "Enter the bucket name: lowercase letters, numbers and hyphens.", helper: "Keep it private: files are shared through signed links." },
    ],
    summary: (v) => v.bucket || null,
    check: async (v, s) => {
      const client = new S3Client({
        region: "auto",
        endpoint: `https://${v.accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: v.accessKeyId, secretAccessKey: s.secretAccessKey },
      });
      try {
        await client.send(new HeadBucketCommand({ Bucket: v.bucket }), { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
        return null;
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        checkFailed("r2", status ?? "network");
        if (status === 404) return "That bucket doesn't exist in this Cloudflare account.";
        if (status === 401 || status === 403) return "R2 didn't accept the access key, or the key can't use this bucket.";
        // A wrong account ID fails before any HTTP status (the host doesn't exist).
        return "Couldn't reach R2 for this account. Check the account ID.";
      } finally {
        client.destroy();
      }
    },
  },
  {
    code: "firebase",
    service: "push",
    name: "Firebase",
    description: "Push notifications to the Android and iOS apps.",
    icon: "bell",
    fields: [
      { key: "projectId", label: "Project ID", kind: "text", placeholder: "For example, qwiksoo-prod", half: true },
      { key: "senderId", label: "Sender ID", kind: "text", pattern: "^\\d{8,14}$", patternMessage: "Enter the numeric sender ID from Firebase.", half: true },
      { key: "serviceAccount", label: "Service account key", kind: "file", helper: "A JSON key from Firebase › Project settings › Service accounts." },
    ],
    summary: (v) => v.projectId || null,
    // Swaps the service account for a Google access token: the same step every push send starts with.
    check: async (v, s) => {
      const key = parseJsonObject(s.serviceAccount);
      if (!key || typeof key.private_key !== "string" || typeof key.client_email !== "string") return "That file isn't a Firebase service account key. Download a new key from Firebase.";
      if (key.project_id !== v.projectId) return `The key is for the project ${String(key.project_id)}, not ${v.projectId}.`;

      let assertion: string;
      try {
        assertion = jwt.sign({ scope: "https://www.googleapis.com/auth/firebase.messaging" }, key.private_key, {
          algorithm: "RS256",
          issuer: key.client_email,
          audience: "https://oauth2.googleapis.com/token",
          expiresIn: 300,
        });
      } catch {
        return "The private key in that file can't be read. Download a new key from Firebase.";
      }
      const res = await axios
        .post("https://oauth2.googleapis.com/token", new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }), { timeout: TIMEOUT_MS, validateStatus: () => true })
        .catch(() => null);
      if (res?.status === 200) return null;
      checkFailed("firebase", res?.status ?? "network");
      return res ? "Google didn't accept the service account key. It may have been deleted; download a new one." : UNREACHABLE("Google");
    },
  },
];

export const PROVIDER_CODES = INTEGRATION_PROVIDERS.map((p) => p.code) as [string, ...string[]];
export const isSecretKind = (kind: FieldKind) => kind === "secret" || kind === "file";

export const readSettings = (json: Prisma.JsonValue): StoredSettings => {
  const raw = (json ?? {}) as Partial<StoredSettings>;
  return { values: raw.values ?? {}, secrets: raw.secrets ?? {} };
};

const secretValues = (settings: StoredSettings): Values => Object.fromEntries(Object.entries(settings.secrets).map(([key, s]) => [key, s.value]));

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text ?? "");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Status from the saved settings: nothing yet, something missing, or the provider's real check. */
export async function checkIntegration(
  entry: ProviderEntry,
  settings: StoredSettings,
  mode: sys_integration_mode | null
): Promise<{ status: sys_integration_status; error: string | null }> {
  const filled = (f: IntegrationField) => Boolean(isSecretKind(f.kind) ? settings.secrets[f.key]?.value : settings.values[f.key]);
  if (!entry.fields.some(filled)) return { status: "NOT_CONNECTED", error: null };

  const missing = entry.fields.filter((f) => !f.optional && !filled(f)).map((f) => f.label.toLowerCase());
  if (entry.hasMode && !mode) missing.unshift("mode");
  if (missing.length) return { status: "ERROR", error: `Missing ${missing.join(", ")}. Add ${missing.length === 1 ? "it" : "them"} and save.` };

  const error = entry.check ? await entry.check(settings.values, secretValues(settings), mode) : null;
  return error ? { status: "ERROR", error } : { status: "CONNECTED", error: null };
}

/** Picks the connection in use per service and stores it in Redis with no expiry. Call after every write. */
export async function refreshIntegrations(): Promise<ActiveMap> {
  const rows = await prisma.sys_integration.findMany({
    where: { isActive: true, status: "CONNECTED", provider: { in: PROVIDER_CODES } },
    orderBy: [{ activatedAt: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }],
    select: { id: true, service: true, provider: true, name: true, mode: true, settings: true },
  });

  const active: ActiveMap = {};
  for (const row of rows) {
    const service = row.service as IntegrationServiceId;
    if (active[service]) continue;
    const settings = readSettings(row.settings);
    active[service] = { id: row.id, provider: row.provider, name: row.name, mode: row.mode, values: settings.values, secrets: secretValues(settings) };
  }
  // Overwrites the old copy in one step, so a reader never sees it missing.
  await redisService.set(CACHE_KEY, active);
  return active;
}

/** The connection in use for a service, or null when none is on and working. Reloads Redis if it was wiped. */
export async function getActiveIntegration(service: IntegrationServiceId): Promise<ActiveIntegration | null> {
  const active = (await redisService.get<ActiveMap>(CACHE_KEY)) ?? (await refreshIntegrations());
  return active[service] ?? null;
}
