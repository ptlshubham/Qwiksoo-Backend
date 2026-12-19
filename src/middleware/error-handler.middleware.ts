import type { ErrorRequestHandler } from "express";
import { Prisma } from "@prisma/client";
import { ApiError, ValidationError } from "../utils/api-errors";
import { logger } from "../utils/logger";
import { runWithRequest } from "../utils/request-context";

const CLIENT_LEFT = ["ECONNABORTED", "ECONNRESET", "EPIPE"];

/**
 * The one place an error becomes a response. Express 5 forwards anything a handler throws or
 * rejects with to here, so routes do not need try/catch.
 *
 *   ApiError (utils/api-errors.ts)  -> its status, code and user-facing message (+ field for ValidationError)
 *   Prisma P2025 (record not found) -> 404
 *   Prisma P2002 (unique violation) -> 409, generic message (the constraint name is internal)
 *   body-parser errors              -> 400 / 413, generic message
 *   anything else                   -> 500 "Internal Server Error", details logged and saved to System > Error logs
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const requestId = req.requestId;
  // File uploads lose the current request, so it is set again here.
  const logUnexpected = () =>
    runWithRequest(req, () => logger.error("Unhandled error", { requestId, method: req.method, path: req.path, error: err }));

  if (res.headersSent) {
    // The person closed the page during a download: not a server error.
    if (!CLIENT_LEFT.includes((err as { code?: string })?.code ?? "")) logUnexpected();
    next(err);
    return;
  }

  const send = (status: number, code: string, message: string, field?: string) => {
    res.status(status).json({ success: false, code, message, field, requestId });
  };

  if (err instanceof ApiError) {
    // `field` (ValidationError only) lets the portal show the message under that input.
    send(err.statusCode, err.code, err.message, err instanceof ValidationError ? err.field : undefined);
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2025") {
      send(404, "NOT_FOUND", "Not found");
      return;
    }
    if (err.code === "P2002") {
      send(409, "CONFLICT", "A record with these details already exists.");
      return;
    }
  }

  // body-parser sets `status` and `type` (entity.parse.failed, entity.too.large, ...).
  const status = (err as { status?: unknown })?.status;
  const type = (err as { type?: unknown })?.type;
  if (typeof status === "number" && status >= 400 && status < 500 && typeof type === "string") {
    send(status, "BAD_REQUEST", status === 413 ? "Request body is too large" : "Malformed request body");
    return;
  }

  logUnexpected();
  send(500, "INTERNAL_SERVER_ERROR", "Internal Server Error");
};
