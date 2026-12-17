import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";

/**
 * npm run check:error-sanitizer
 *
 * Two things stand between an exception and the client: errorHandler (answers every thrown
 * error) and sanitizeErrorResponses (scrubs any 5xx body a route built itself). This check:
 *
 *   1. reads src/app.ts and fails unless the sanitizer is registered before the routes and the
 *      error handler after them - a reorder would silently reopen the leak;
 *   2. boots a throwaway app on a loopback port (no database) and asserts real responses:
 *      internals never leave on a 5xx, user-facing 4xx messages survive.
 */

process.env.NODE_ENV = "production"; // scrubbing is off in development
process.env.LOG_LEVEL = "silent"; // the handler logs each 500; not useful here

// require(), not import: imports are hoisted above the two lines above, and the modules read
// NODE_ENV / LOG_LEVEL when they load.
const express = require("express") as typeof import("express");
const { Prisma } = require("@prisma/client") as typeof import("@prisma/client");
const { requestId } = require("../src/middleware/request-id.middleware") as typeof import("../src/middleware/request-id.middleware");
const { sanitizeErrorResponses } = require("../src/middleware/error-sanitizer.middleware") as typeof import("../src/middleware/error-sanitizer.middleware");
const { errorHandler } = require("../src/middleware/error-handler.middleware") as typeof import("../src/middleware/error-handler.middleware");
const { NotFoundError } = require("../src/utils/api-errors") as typeof import("../src/utils/api-errors");
const { errorResponse, successResponse } = require("../src/utils/responseHandler") as typeof import("../src/utils/responseHandler");

let failures = 0;
const report = (ok: boolean, label: string, detail: string) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label.padEnd(42)} ${detail}`);
};

// ---------------------------------------------------------------- 1. registration order

const appSource = fs.readFileSync(path.join(process.cwd(), "src", "app.ts"), "utf8");
const at = (needle: string) => appSource.indexOf(needle);
const sanitizerAt = at("app.use(sanitizeErrorResponses)");
const routesAt = at("app.use(routes)");
const handlerAt = at("app.use(errorHandler)");
report(
  sanitizerAt !== -1 && routesAt !== -1 && handlerAt !== -1 && sanitizerAt < routesAt && routesAt < handlerAt,
  "app.ts: sanitizer < routes < errorHandler",
  `(${sanitizerAt}, ${routesAt}, ${handlerAt})`
);

// ---------------------------------------------------------------- 2. behaviour

const LEAK =
  "Invalid `prisma.user.update()` invocation in /srv/qwiksoo/dist/routes/api-webapp/team/users/users-handler.js:88:21";

const app = express();
app.use(requestId);
app.use(sanitizeErrorResponses);
app.use(express.json());

app.get("/raw-500", (_req, res) => {
  res.status(500).json({ success: false, message: LEAK });
});
app.get("/raw-500-keys", (_req, res) => {
  res.status(500).json({ success: false, message: "x", error: LEAK, details: { sql: "SELECT * FROM user" } });
});
app.get("/raw-503", (_req, res) => {
  res.status(503).json({ success: false, message: LEAK });
});
app.get("/thrown", () => {
  throw new Error(LEAK);
});
app.get("/rejected", async () => {
  throw new Error(LEAK);
});
app.get("/not-found", () => {
  throw new NotFoundError("User not found");
});
app.get("/prisma-p2025", () => {
  throw new Prisma.PrismaClientKnownRequestError(LEAK, { code: "P2025", clientVersion: "check" });
});
app.get("/prisma-p2002", () => {
  throw new Prisma.PrismaClientKnownRequestError(LEAK, { code: "P2002", clientVersion: "check" });
});
app.get("/conflict-4xx", (_req, res) => {
  errorResponse(res, "Email already exists", 409, "CONFLICT");
});
app.get("/ok", (_req, res) => {
  successResponse(res, "Users", [{ id: 1 }]);
});
app.post("/json", (_req, res) => {
  successResponse(res, "parsed");
});
app.use(errorHandler);

interface Result {
  status: number;
  body: string;
}

function call(port: number, method: string, urlPath: string, payload?: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method, headers: payload ? { "Content-Type": "application/json" } : {} },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const noLeak = (body: string) => !body.includes("/srv/qwiksoo") && !body.includes("prisma.user") && !body.includes("SELECT");

const CASES: Array<[string, string, string | undefined, (r: Result) => boolean]> = [
  ["GET", "/raw-500", undefined, (r) => r.status === 500 && noLeak(r.body) && r.body.includes("Internal Server Error")],
  ["GET", "/raw-500-keys", undefined, (r) => r.status === 500 && noLeak(r.body) && !r.body.includes("details")],
  ["GET", "/raw-503", undefined, (r) => r.status === 503 && noLeak(r.body)],
  ["GET", "/thrown", undefined, (r) => r.status === 500 && noLeak(r.body) && r.body.includes("requestId")],
  ["GET", "/rejected", undefined, (r) => r.status === 500 && noLeak(r.body)],
  ["GET", "/not-found", undefined, (r) => r.status === 404 && r.body.includes("User not found")],
  ["GET", "/prisma-p2025", undefined, (r) => r.status === 404 && noLeak(r.body)],
  ["GET", "/prisma-p2002", undefined, (r) => r.status === 409 && noLeak(r.body)],
  ["GET", "/conflict-4xx", undefined, (r) => r.status === 409 && r.body.includes("Email already exists")],
  ["GET", "/ok", undefined, (r) => r.status === 200 && r.body.includes('"id":1')],
  ["POST", "/json", "{not json", (r) => r.status === 400 && r.body.includes("Malformed request body")],
];

const server = http.createServer(app);
server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address() as AddressInfo;
  for (const [method, urlPath, payload, check] of CASES) {
    const result = await call(port, method, urlPath, payload);
    report(check(result), `${method} ${urlPath}`, `-> ${result.status} ${result.body.slice(0, 90)}`);
  }
  server.close();
  console.log(failures ? `\n✗ error sanitizer: ${failures} failure(s)` : "\n✓ error sanitizer: internals never reach the client.");
  process.exit(failures ? 1 : 0);
});
