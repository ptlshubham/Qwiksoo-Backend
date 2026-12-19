import { execSync } from "child_process";

/**
 * npm run check:audit   (needs network: it asks the npm registry)
 *
 * Fails on any high or critical advisory in production dependencies, except the ones listed
 * in ACCEPTED below with a reason. An accepted advisory that no longer appears also fails, so
 * the list cannot quietly outlive its reason.
 *
 * Why not plain `npm audit --audit-level=high`: it cannot exclude one advisory, so a single
 * unfixable finding would force the whole gate to non-blocking - which is how qwiksoo ended up
 * with an audit step that never fails.
 */

const ACCEPTED: Record<string, string> = {
  "GHSA-ggr8-5vv4-36mx":
    "deepmerge-ts, inside the prisma CLI's config loader (@prisma/config). The CLI runs only at build/deploy time on our own config; the server never loads it. Fixed only in prisma 7 - remove this entry when upgrading.",
  "GHSA-7589-6fvf-x4pw":
    "effect (Schema.TemplateLiteral ReDoS), same path: prisma CLI -> @prisma/config. Not reachable by request input. Fixed only in prisma 7.",
};

const BLOCKING = new Set(["high", "critical"]);

interface Advisory {
  url?: string;
  title?: string;
  severity?: string;
}

function main(): void {
  let raw: string;
  try {
    raw = execSync("npm audit --omit=dev --json", { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    // npm audit exits non-zero when it finds anything; the JSON is still on stdout.
    raw = (error as { stdout?: string }).stdout ?? "";
  }

  const report = JSON.parse(raw) as { vulnerabilities?: Record<string, { via: Array<string | Advisory> }> };
  const found = new Map<string, Advisory>();
  for (const vulnerability of Object.values(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via) {
      if (typeof via === "string" || !via.url) continue;
      const id = via.url.split("/").pop() ?? via.url;
      found.set(id, via);
    }
  }

  const problems: string[] = [];
  for (const [id, advisory] of found) {
    if (!BLOCKING.has(advisory.severity ?? "")) continue;
    if (id in ACCEPTED) continue;
    problems.push(`  ${advisory.severity}  ${id}  ${advisory.title ?? ""}\n    ${advisory.url}`);
  }
  for (const id of Object.keys(ACCEPTED)) {
    if (!found.has(id)) problems.push(`  stale ACCEPTED entry ${id} - it no longer appears; remove it from scripts/check-audit.ts`);
  }

  if (problems.length === 0) {
    const accepted = Object.keys(ACCEPTED).length;
    console.log(`✓ audit: no unaccepted high/critical advisories in production dependencies (${accepted} accepted with reasons).`);
    return;
  }

  console.error(`\n✗ audit: ${problems.length} problem(s)\n`);
  for (const problem of problems) console.error(`${problem}\n`);
  console.error("Upgrade the dependency. Accept an advisory only with a reason a reviewer can check.\n");
  process.exit(1);
}

main();
