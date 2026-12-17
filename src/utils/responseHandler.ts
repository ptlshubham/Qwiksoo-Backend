import type { Response } from "express";

/**
 * Response shape every route uses:
 *   success: { success: true,  message, data }
 *   failure: { success: false, code, message, requestId }   (built by the error handler)
 *
 * For failures, prefer throwing a typed error from utils/api-errors.ts. errorResponse exists
 * for the rare 4xx a route builds itself; its message must be one you wrote for the user -
 * never an exception's message.
 */

export function successResponse<T>(res: Response, message: string, data: T | null = null, statusCode = 200): void {
  res.status(statusCode).json({ success: true, message, data });
}

export function errorResponse(res: Response, message: string, statusCode = 400, code = "BAD_REQUEST"): void {
  res.status(statusCode).json({ success: false, code, message, requestId: res.req.requestId });
}
