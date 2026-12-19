import type { Request, RequestHandler } from "express";
import { HEALTH_CHECK_REQUEST_ID } from "../services/health/health-check.service";
import { recordEndpoint } from "../services/monitoring/endpoint-stats.service";
import { recordRequest } from "../services/monitoring/request-metrics.service";

const MAX_ROUTES = 500;
// Paths match in any letter case, so the first spelling seen is the one that counts.
const knownRoutes = new Map<string, string>();
const ID = /^\d+$|^(?=.*\d)[\w.~@-]{16,}$/;

/**
 * "/superAdmin/error-logs" + "/:id/resolve". Built from the end of the URL, because Express has already
 * cleared req.baseUrl when a request ends in the error handler.
 */
function routePattern(req: Request, failed: boolean): string | null {
  const path: unknown = req.route?.path;
  const url = req.originalUrl.split("?")[0].split("/").filter(Boolean);
  // Failed before its route, e.g. the sign-in check without a database: the URL says which call it was.
  if (typeof path !== "string") return failed ? `/${url.map((part) => (ID.test(part) ? ":id" : part)).join("/")}` : null;
  const route = path.split("/").filter(Boolean);
  const base = path.includes("*") ? url.slice(0, 1) : url.slice(0, url.length - route.length);
  return `/${[...base, ...route].join("/")}`;
}

function knownRoute(route: string): string | null {
  const key = route.toLowerCase();
  if (!knownRoutes.has(key) && knownRoutes.size < MAX_ROUTES) knownRoutes.set(key, route);
  return knownRoutes.get(key) ?? null;
}

/** Counts each answered request for System > Monitoring (Performance and Server health). Not our own checks, nor /health. */
export const requestMetrics: RequestHandler = (req, res, next) => {
  const start = performance.now();
  res.once("finish", () => {
    if (req.originalUrl.split("?")[0] === "/health" || req.requestId === HEALTH_CHECK_REQUEST_ID) return;
    const failed = res.statusCode >= 500;
    const ms = performance.now() - start;
    const pattern = routePattern(req, failed);
    const route = pattern && knownRoute(pattern);
    recordRequest(route && `${req.method} ${route}`, ms, failed);
    recordEndpoint(req.method, route, ms, res.statusCode);
  });
  next();
};
