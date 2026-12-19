import fs from "fs";
import path from "path";
import { lineOf, listFiles, relative, ROOT, stripComments } from "./lib/source-files";

/**
 * npm run check:route-guards
 *
 * Fails when a route ships without its authentication guard. There is no global auth
 * middleware in this app, so a route added to a file with no guard is an anonymous endpoint -
 * the most common bug class in qwiksoo. This makes it a build failure instead.
 *
 * Rules, for every -api.ts under src/routes/ (api-webapp and api-app):
 *   - routes under superAdmin/ need platformAuthMiddleware; there is no other guard yet, so
 *     every other route must be in PUBLIC_ROUTES;
 *   - the guard is either in the route's own middleware list, or in a `router.use(guard)` that
 *     comes BEFORE the route in the file (Express runs them in order - a route defined above
 *     router.use is not covered);
 *   - platformAuthMiddleware may not appear outside superAdmin/;
 *   - routes are written as router.<method>("path", ...) - the form this check can read;
 *   - routes are defined in -api.ts files only, never in a .routing.ts aggregator.
 *
 * A route that is public on purpose goes in PUBLIC_ROUTES with a reason a reviewer can check.
 * A stale entry (route gone) also fails, so the list stays honest.
 */

const ROUTES_DIR = path.join(ROOT, "src", "routes");

interface PublicRoute {
  file: string;
  method: string;
  path: string;
  reason: string;
}

const PUBLIC_ROUTES: PublicRoute[] = [
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/login",
    reason: "Platform sign-in. Login lockout, IP rate limit and captcha.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/login/two-factor",
    reason: "Finishes a sign-in with the authenticator code. Needs the challenge token from a correct password; attempt counter with blocks, OTP and IP rate limits.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/refresh-token",
    reason: "Admin refresh on the httpOnly cookie. CSRF-guarded by validateRequestOrigin.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/forgot-password",
    reason: "Emails a reset code. Same answer for every email; IP rate limit and captcha.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/verify-reset-code",
    reason: "Checks the emailed code. Attempt counter with blocks, OTP rate limit.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/reset-password",
    reason: "Needs the one-use token from a verified code. IP rate limit.",
  },
  {
    file: "src/routes/api-webapp/superAdmin/auth/platform-auth-api.ts",
    method: "POST",
    path: "/accept-invite",
    reason: "Needs the invite token from the email. Attempt counter with blocks, IP rate limit.",
  },
  {
    file: "src/routes/api-webapp/files/files-api.ts",
    method: "GET",
    path: "/*key",
    reason: "File links for <img> tags and the apps, which can't send a token. Random UUID keys; R2 redirects to a signed link. IP rate limit.",
  },
  {
    file: "src/routes/api-app/version-check/version-check-api.ts",
    method: "GET",
    path: "/",
    reason: "The apps' launch check, before sign-in. Reads only what the store already shows; IP rate limit.",
  },
];

const ROUTE_RE = /\brouter\.(get|post|put|patch|delete|all|options|head)\s*\(\s*(["'`])([^"'`]*)\2/g;

interface Problem {
  file: string;
  line: number;
  message: string;
}

function guardUseIndex(source: string, guard: string): number {
  const match = new RegExp(`\\brouter\\.use\\s*\\([^;]*?\\b${guard}\\b`).exec(source);
  return match ? match.index : -1;
}

function main(): void {
  const problems: Problem[] = [];
  const seenPublic = new Set<string>();

  const files = listFiles(ROUTES_DIR, (file) => file.endsWith(".ts"));

  for (const file of files) {
    const rel = relative(file);
    const source = stripComments(fs.readFileSync(file, "utf8"));
    const isApiFile = rel.endsWith("-api.ts");
    const isPlatform = rel.startsWith("src/routes/api-webapp/superAdmin/");
    const guard = isPlatform ? "platformAuthMiddleware" : "authMiddleware";
    const wrongGuard = isPlatform ? "authMiddleware" : "platformAuthMiddleware";

    const routes = [...source.matchAll(ROUTE_RE)];

    if (!isApiFile) {
      for (const route of routes) {
        problems.push({
          file: rel,
          line: lineOf(source, route.index ?? 0),
          message: `route defined outside a -api.ts file - move it to a feature's -api.ts`,
        });
      }
      continue;
    }

    const routerVar = /\bconst\s+(\w+)\s*=\s*(?:express\.)?Router\s*\(/.exec(source);
    if (routerVar && routerVar[1] !== "router") {
      problems.push({ file: rel, line: lineOf(source, routerVar.index), message: `name the Router "router" so this check can read the file` });
    }

    const routeChain = /\brouter\.route\s*\(/.exec(source);
    if (routeChain) {
      problems.push({ file: rel, line: lineOf(source, routeChain.index), message: `router.route(...) is not supported - use router.<method>("path", ...)` });
    }

    const wrong = new RegExp(`\\b${wrongGuard}\\b`).exec(source);
    if (wrong) {
      problems.push({
        file: rel,
        line: lineOf(source, wrong.index),
        message: isPlatform
          ? "authMiddleware used on a platform route - use platformAuthMiddleware"
          : "platformAuthMiddleware used outside superAdmin/ - platform routes live under /superAdmin",
      });
    }

    const useIndex = guardUseIndex(source, guard);

    routes.forEach((route, n) => {
      const index = route.index ?? 0;
      const method = route[1].toUpperCase();
      const routePath = route[3];

      // The route's own middleware list: from the path to its handler arrow (or the next route).
      const nextRoute = routes[n + 1]?.index ?? source.length;
      const arrow = source.indexOf("=>", index);
      const end = arrow !== -1 && arrow < nextRoute ? arrow : nextRoute;
      const ownArgs = source.slice(index + route[0].length, end);

      const guarded = (useIndex !== -1 && useIndex < index) || new RegExp(`\\b${guard}\\b`).test(ownArgs);
      if (guarded) return;

      const key = `${rel} ${method} ${routePath}`;
      if (PUBLIC_ROUTES.some((p) => p.file === rel && p.method === method && p.path === routePath)) {
        seenPublic.add(key);
        return;
      }

      problems.push({ file: rel, line: lineOf(source, index), message: isPlatform ? `${method} ${routePath} has no ${guard}` : `${method} ${routePath} is outside superAdmin/ - add it to PUBLIC_ROUTES with a reason` });
    });
  }

  for (const p of PUBLIC_ROUTES) {
    if (!seenPublic.has(`${p.file} ${p.method} ${p.path}`)) {
      problems.push({ file: p.file, line: 0, message: `stale PUBLIC_ROUTES entry ${p.method} ${p.path} - remove it from scripts/check-route-guards.ts` });
    }
  }

  if (problems.length === 0) {
    console.log(`✓ route guards: every route in ${files.length} file(s) is guarded or explicitly public.`);
    return;
  }

  console.error(`\n✗ route guards: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`  ${p.file}${p.line ? `:${p.line}` : ""}\n    ${p.message}\n`);
  console.error(
    "Add the guard to the route, or `router.use(guard)` above it. A route that must be public goes in\n" +
      "PUBLIC_ROUTES in scripts/check-route-guards.ts with a reason. See docs/security/SECURITY_RULES.md §8.\n"
  );
  process.exit(1);
}

main();
