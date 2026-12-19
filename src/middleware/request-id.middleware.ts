import { randomUUID } from "crypto";
import type { RequestHandler } from "express";
import { trackRequest } from "../utils/request-context";

/** Only ids that are safe to echo into logs and headers are accepted from the caller. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Gives every request a correlation id (X-Request-Id). Error responses carry it, and the
 * server log line for the same failure carries it, so a user's "I got an error" can be traced.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get("X-Request-Id");
  const id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  req.requestId = id;
  res.setHeader("X-Request-Id", id);
  trackRequest(req, res, next);
};
