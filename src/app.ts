import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env } from "./config/env";
import { errorHandler } from "./middleware/error-handler.middleware";
import { sanitizeErrorResponses } from "./middleware/error-sanitizer.middleware";
import { isAllowedOrigin, validateRequestOrigin } from "./middleware/origin-validation.middleware";
import { requestId } from "./middleware/request-id.middleware";
import { requestMetrics } from "./middleware/request-metrics.middleware";
import routes from "./routes";

/**
 * Global middleware, in this order. The order is part of the security model - see
 * SECURITY_RULES.md §8 before moving anything. check:error-sanitizer verifies the sanitizer
 * still comes before the routes and the error handler after them.
 *
 * There is no global authentication. Each -api.ts file guards itself, and
 * check:route-guards fails the build when one does not.
 */
const app = express();

// req.ip is what every rate limiter keys on. Trust exactly as many proxy hops as there are:
// trusting more lets a client set its own IP with X-Forwarded-For and walk past the limits.
app.set("trust proxy", env.TRUST_PROXY);

app.use(requestId);
app.use(requestMetrics);

// Before anything that can answer, so it wraps every res.json - routes included.
app.use(sanitizeErrorResponses);

// JSON API: nothing here should render or be framed.
app.use(
  helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: "same-site" },
  })
);

app.use(
  cors({
    origin: (origin, callback) => callback(null, !origin || isAllowedOrigin(origin, env.CORS_ORIGINS)),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
    exposedHeaders: ["X-Request-Id"],
  })
);

// CSRF: after cors() so a refused preflight still gets CORS headers, before every router.
app.use(validateRequestOrigin(env.CORS_ORIGINS));

app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

// Public on purpose: load-balancer probe. Reveals nothing about the deployment.
app.get("/health", (_req, res) => {
  res.json({ success: true, message: "ok" });
});

app.use(routes);

app.use((req, res) => {
  res.status(404).json({ success: false, code: "ROUTE_NOT_FOUND", message: "Route not found", requestId: req.requestId });
});

app.use(errorHandler);

export default app;
