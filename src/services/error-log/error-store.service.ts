// Saves every unexpected error to sys_error_log, one row per problem (System > Error logs).
import type { Prisma, sys_error_severity, sys_error_source } from "@prisma/client";
import prisma from "../../config/dbPrisma";
import { logger } from "../../utils/logger";
import { currentRequest } from "../../utils/request-context";
import { notifyChanged } from "../socket/socket.service";
import { errorContext, errorFingerprint, errorMessage, errorSeverity, errorStack, errorType, locateError, toError } from "./error-details";

interface CaptureOptions {
  source?: sys_error_source;
  severity?: sys_error_severity;
  logMessage?: string;
  fields?: Record<string, unknown>;
  /** The stack of the line that logged it, for errors that start inside a library. */
  callSite?: string;
}

const FATAL_WAIT_MS = 3000;
const RESOLVED_DAYS = 30;
const MINOR_DAYS = 14;

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

// The plain logger: installErrorCapture() replaces logger.error.
const writeLog = logger.error.bind(logger);

/** Never throws: a database that is down must not break the request that failed. */
async function saveError(error: Error, options: CaptureOptions): Promise<void> {
  try {
    const { location, loggedAt, appStack } = locateError(error, options.callSite);
    const { logMessage, fields } = options;
    const context = errorContext(error, { request: currentRequest(), logMessage, fields, loggedAt, appStack }) as Prisma.InputJsonObject;
    const fingerprint = errorFingerprint(error, location);
    await prisma.sys_error_log.upsert({
      where: { fingerprint },
      create: {
        fingerprint,
        severity: options.severity ?? errorSeverity(error),
        source: options.source ?? "API",
        errorType: errorType(error),
        message: errorMessage(error),
        location,
        stack: errorStack(error),
        context,
      },
      // A resolved error that happens again is open again.
      update: { count: { increment: 1 }, lastSeenAt: new Date(), status: "OPEN", resolvedAt: null, resolvedByName: null, context },
      select: { id: true },
    });
    notifyChanged("errorLogs");
  } catch (reason) {
    // warn, not error: an error here would be captured again.
    logger.warn("[error-log] not saved", { error: reason });
  }
}

/** From now on every logger.error() is also saved. Called once by each process, so scripts and checks don't write to the table. */
export function installErrorCapture(source: sys_error_source = "API"): void {
  const capture = (message: unknown, meta?: Record<string, unknown>) => {
    writeLog(message as string, meta);
    // The request in it is already stored on its own.
    const { error, method: _method, path: _path, requestId: _requestId, ...fields } = meta ?? {};
    const site: { stack?: string } = {};
    Error.captureStackTrace(site, capture);
    if (error instanceof Error) {
      void saveError(error, { source, logMessage: String(message), fields, callSite: site.stack });
    } else {
      const detail = error ?? fields.detail;
      const logged = new Error(detail ? `${String(message)}: ${String(detail)}` : String(message));
      logged.stack = site.stack;
      void saveError(logged, { source, fields: { ...fields, detail: undefined } });
    }
    return logger;
  };
  logger.error = capture as typeof logger.error;
}

/** A background job that failed for good. Its own function, because in development jobs run inside the API. */
export function captureJobError(message: string, error: Error, fields: Record<string, unknown>): void {
  writeLog(message, { error, ...fields });
  void saveError(error, { source: "WORKER", logMessage: message, fields });
}

/** Open critical and major errors are never removed: someone has to resolve them. */
export async function cleanErrorLogs(): Promise<number> {
  const { count } = await prisma.sys_error_log.deleteMany({
    where: {
      OR: [
        { status: "RESOLVED", lastSeenAt: { lt: daysAgo(RESOLVED_DAYS) } },
        { severity: "MINOR", lastSeenAt: { lt: daysAgo(MINOR_DAYS) } },
      ],
    },
  });
  return count;
}

/** For a crash: logs it and waits for the save, but not for long, because the process is about to stop. */
export async function captureFatal(message: string, reason: unknown, source: sys_error_source): Promise<void> {
  const error = toError(reason);
  writeLog(message, { error });
  await Promise.race([
    saveError(error, { source, severity: "CRITICAL", logMessage: message }),
    new Promise((resolve) => setTimeout(resolve, FATAL_WAIT_MS)),
  ]);
}
