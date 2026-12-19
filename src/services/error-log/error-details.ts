// Turns any thrown value into what the Error logs page shows. No database here.
import type { sys_error_severity } from "@prisma/client";
import { isAxiosError } from "axios";
import { createHash } from "crypto";
import type { Request } from "express";
import path from "path";
import { fileURLToPath } from "url";

const MAX_MESSAGE = 2000;
const MAX_STACK = 10_000;
const MAX_APP_FRAMES = 8;
const FRAME = /^\s*at (?:(.*?) \()?(?:async )?(.+?):(\d+):\d+\)?$/;
// Libraries, Node and the code that records errors are never the place to fix.
const NOT_OUR_CODE =
  /node_modules|^node:|[\\/]services[\\/]error-log[\\/]|[\\/]utils[\\/](logger|request-context)\.|[\\/]middleware[\\/](error-handler|request-id)\./;
const SECRET_NAME = "(?:pass(?:word|code)?|secret|token|api[-_]?key|authorization|cookie|otp)";
const SECRET_KEY = new RegExp(SECRET_NAME, "i");
const SECRET_PAIR = new RegExp(`([\\w-]*${SECRET_NAME}[\\w-]*["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}]+)`, "gi");
// Which host failed, and how far an email got.
const NETWORK_FIELDS = ["syscall", "address", "port", "hostname", "command", "responseCode"] as const;

type Fields = Record<string, unknown>;

export const toError = (value: unknown): Error => (value instanceof Error ? value : new Error(String(value)));

const fieldsOf = (error: Error) => error as unknown as Fields;
const codeOf = (error: Error): string => String(fieldsOf(error).code ?? fieldsOf(error).errorCode ?? "");

/** Hides passwords, tokens, emails and phone numbers inside free text. */
export function redactText(text: string): string {
  return text
    .replace(/(\w+:\/\/)[^\s/@]+@/g, "$1[hidden]@")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [hidden]")
    .replace(SECRET_PAIR, "$1[hidden]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\b\d{10,13}\b/g, "[number]");
}

/** Prisma puts the whole query in its message, data included. Keep the call and the reason. */
function prismaMessage(error: Error): string {
  const lines = error.message.split("\n").map((line) => line.trim()).filter(Boolean);
  const call = /^Invalid `[^`]+` invocation/.exec(lines[0] ?? "")?.[0];
  if (!call) return lines.join(" ");
  const marker = lines.map((line) => line.startsWith("→")).lastIndexOf(true);
  const reason = error.name === "PrismaClientValidationError" ? lines.slice(-1) : lines.slice(Math.max(marker, 0) + 1);
  return `${call}: ${reason.join(" ")}`;
}

export function errorMessage(error: Error): string {
  // A refused connection is an AggregateError with an empty message.
  const inner = error instanceof AggregateError ? toError(error.errors[0]).message : "";
  const text = error.name.startsWith("PrismaClient") ? prismaMessage(error) : error.message || inner || codeOf(error) || "Unknown error";
  return redactText(text.slice(0, MAX_MESSAGE));
}

export const errorType = (error: Error): string => (error.name || "Error").slice(0, 150);

/** Only the frames: the first lines of a stack repeat the message, which is cleaned separately. */
export function errorStack(error: Error): string | null {
  const frames = (error.stack ?? "").split("\n").filter((line) => /^\s*at /.test(line));
  return frames.length ? `${errorType(error)}: ${errorMessage(error)}\n${frames.join("\n")}`.slice(0, MAX_STACK) : null;
}

export function errorSeverity(error: Error): sys_error_severity {
  const code = codeOf(error);
  const status = Number(fieldsOf(error).statusCode ?? fieldsOf(error).status ?? 0);
  // The server, the database or Redis can't be used.
  if (/^(EADDRINUSE|ECONNREFUSED|ENOSPC|P1\d{3})$/.test(code)) return "CRITICAL";
  if (error.name === "PrismaClientInitializationError" || error.name === "PrismaClientRustPanicError") return "CRITICAL";
  // Another service said no, or the connection was dropped.
  if ((status >= 400 && status < 500) || code === "ECONNRESET" || code === "ECONNABORTED") return "MINOR";
  return "MAJOR";
}

/** The same problem gives the same value, whatever ids and numbers are in its message. */
export function errorFingerprint(error: Error, location: string | null): string {
  const message = errorMessage(error)
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\d+/g, "<n>");
  return createHash("sha256").update([errorType(error), codeOf(error), message, location ?? ""].join("|")).digest("hex");
}

// ---------------------------------------------------------------- where it happened

interface Frame {
  where: string;
  label: string;
}

function ourFrames(stack: string | undefined): Frame[] {
  return (stack ?? "").split("\n").flatMap((line) => {
    const match = FRAME.exec(line);
    if (!match) return [];
    const file = match[2].startsWith("file://") ? fileURLToPath(match[2]) : match[2];
    if (NOT_OUR_CODE.test(file)) return [];
    const where = `${path.relative(process.cwd(), file).split(path.sep).join("/")}:${match[3]}`;
    return [{ where, label: match[1] ? `${match[1].replace(/^async /, "")} (${where})` : where }];
  });
}

/** `location` is where our code threw it. An error born inside a library has none, so the line that logged it is used. */
export function locateError(error: Error, callSite?: string) {
  const thrown = ourFrames(error.stack);
  const logged = ourFrames(callSite);
  const location = (thrown[0] ?? logged[0])?.where ?? null;
  return {
    location: location?.slice(0, 255) ?? null,
    loggedAt: logged[0] && logged[0].where !== location ? logged[0].where : undefined,
    appStack: (thrown.length ? thrown : logged).slice(0, MAX_APP_FRAMES).map((frame) => frame.label),
  };
}

// ---------------------------------------------------------------- what was going on

const hideSecrets = (value: unknown, max: number): string =>
  redactText(
    (typeof value === "string" ? value : (JSON.stringify(value, (key, inner: unknown) => (SECRET_KEY.test(key) ? "[hidden]" : inner)) ?? "")).slice(0, max)
  );

/** A failed call to another service. Its own answer usually says why. */
function describeOutgoingCall(error: Error): Fields | undefined {
  if (!isAxiosError(error) || !error.config) return undefined;
  const body: unknown = error.response?.data;
  const readable = typeof body === "string" || (typeof body === "object" && body !== null && !Buffer.isBuffer(body) && !("pipe" in body));
  return {
    method: (error.config.method ?? "get").toUpperCase(),
    // Without the query string: it can carry keys.
    url: redactText(`${error.config.baseURL ?? ""}${error.config.url ?? ""}`.split("?")[0]).slice(0, 500),
    status: error.response?.status,
    response: readable ? hideSecrets(body, 2000) : undefined,
  };
}

/** Ids and link tokens in the path become ":id", and the query string is dropped. */
const safePath = (url: string): string => url.split("?")[0].replace(/\/(?=[^/]*\d)[\w.~-]{20,}(?=\/|$)/g, "/:id");

const describeRequest = (req: Request): Fields => ({
  method: req.method,
  path: safePath(req.originalUrl).slice(0, 300),
  requestId: req.requestId,
  adminUserId: req.platformUser?.id,
});

/** Plain values only, so nothing large or secret is stored by accident. */
function plainFields(fields: Fields): Fields {
  const entries = Object.entries(fields).filter(([key, value]) => ["string", "number", "boolean"].includes(typeof value) && !SECRET_KEY.test(key));
  return Object.fromEntries(entries.map(([key, value]) => [key, typeof value === "string" ? redactText(value.slice(0, 500)) : value]));
}

export function errorContext(error: Error, extra: { request?: Request; logMessage?: string; fields?: Fields; loggedAt?: string; appStack: string[] }): Fields {
  const own = fieldsOf(error);
  const details = plainFields({
    ...extra.fields,
    ...(codeOf(error) && { code: codeOf(error) }),
    ...Object.fromEntries(NETWORK_FIELDS.map((key) => [key, own[key]])),
  });
  return {
    logMessage: extra.logMessage && redactText(extra.logMessage.slice(0, 300)),
    loggedAt: extra.loggedAt,
    appStack: extra.appStack,
    // Prisma: the model and the fields it is about.
    meta: own.meta ? hideSecrets(own.meta, 1000) : undefined,
    http: describeOutgoingCall(error),
    request: extra.request && describeRequest(extra.request),
    details: Object.keys(details).length ? details : undefined,
  };
}
