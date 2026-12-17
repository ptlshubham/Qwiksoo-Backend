import type { ErrorRequestHandler } from "express";
import { Prisma } from "@prisma/client";
import { ApiError } from "../utils/api-errors";
import { logger } from "../utils/logger";

/**
 * The one place an error becomes a response. Express 5 forwards anything a handler throws or
 * rejects with to here, so routes do not need try/catch.
 *
 *   ApiError (utils/api-errors.ts)  -> its status, code and user-facing message
 *   Prisma P2025 (record not found) -> 404. A scoped write `update({ where: { id, companyId } })`
 *                                      on another company's id lands here: not found, never 403.
 *   Prisma P2002 (unique violation) -> 409, generic message (the constraint name is internal)
 *   body-parser errors              -> 400 / 413, generic message
 *   anything else                   -> 500 "Internal Server Error", details logged only
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const requestId = req.requestId;
  const send = (status: number, code: string, message: string) => {
    res.status(status).json({ success: false, code, message, requestId });
  };

  if (err instanceof ApiError) {
    send(err.statusCode, err.code, err.message);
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

  logger.error("Unhandled error", { requestId, method: req.method, path: req.path, error: err });
  send(500, "INTERNAL_SERVER_ERROR", "Internal Server Error");
};
