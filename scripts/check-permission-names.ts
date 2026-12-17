import fs from "fs";
import path from "path";
import { lineOf, listFiles, relative, ROOT, stripComments } from "./lib/source-files";

/**
 * npm run check:permission-names
 *
 * A permission name that is not in the database denies everyone, forever. This reads every
 * requirePermission("...") / requireAnyPermission([...]) in src/ and fails when a name is not
 * in src/db/seed-data/permissions.json, or is not a string literal (which it could not check).
 *
 * It also checks the JSON itself: no duplicates, and names shaped `<module>.<resource>.<action>`.
 */

const SEED_FILE = path.join(ROOT, "src", "db", "seed-data", "permissions.json");
const MIDDLEWARE_FILE = "src/middleware/permission.middleware.ts";
const NAME_SHAPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

interface Problem {
  file: string;
  line: number;
  message: string;
}

function main(): void {
  const problems: Problem[] = [];
  const seedRel = relative(SEED_FILE);

  const entries = JSON.parse(fs.readFileSync(SEED_FILE, "utf8")) as Array<{ name?: unknown; description?: unknown }>;
  const known = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.name !== "string" || typeof entry.description !== "string" || !entry.description.trim()) {
      problems.push({ file: seedRel, line: 0, message: `entry needs a string name and a description: ${JSON.stringify(entry)}` });
      continue;
    }
    if (!NAME_SHAPE.test(entry.name)) {
      problems.push({ file: seedRel, line: 0, message: `"${entry.name}" is not <module>.<resource>.<action> (lowercase, underscores)` });
    }
    if (known.has(entry.name)) problems.push({ file: seedRel, line: 0, message: `duplicate "${entry.name}"` });
    known.add(entry.name);
  }

  let used = 0;
  const files = listFiles(path.join(ROOT, "src"), (file) => file.endsWith(".ts"));

  for (const file of files) {
    const rel = relative(file);
    if (rel === MIDDLEWARE_FILE) continue;
    const source = stripComments(fs.readFileSync(file, "utf8"));

    for (const call of source.matchAll(/\brequire(Any)?Permission\s*\(/g)) {
      const start = (call.index ?? 0) + call[0].length;
      const line = lineOf(source, call.index ?? 0);
      const isAny = Boolean(call[1]);
      const rest = source.slice(start);

      const argument = isAny ? /^\s*\[([^\]]*)\]\s*\)/.exec(rest) : /^\s*(["'`])([^"'`]*)\1\s*\)/.exec(rest);
      if (!argument) {
        problems.push({ file: rel, line, message: "pass the permission name(s) as string literals so this check can read them" });
        continue;
      }

      const names = isAny ? [...argument[1].matchAll(/(["'`])([^"'`]*)\1/g)].map((m) => m[2]) : [argument[2]];
      if (isAny && (names.length === 0 || argument[1].replace(/(["'`])[^"'`]*\1|[\s,]/g, "") !== "")) {
        problems.push({ file: rel, line, message: "requireAnyPermission takes an array of string literals" });
        continue;
      }

      for (const name of names) {
        used += 1;
        if (!known.has(name)) {
          problems.push({ file: rel, line, message: `"${name}" is not in ${seedRel} - it would deny everyone` });
        }
      }
    }
  }

  if (problems.length === 0) {
    console.log(`✓ permission names: ${used} use(s) checked against ${known.size} seeded permission(s).`);
    return;
  }

  console.error(`\n✗ permission names: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`  ${p.file}${p.line ? `:${p.line}` : ""}\n    ${p.message}\n`);
  console.error("See docs/permissions/ADDING_A_PERMISSION.md.\n");
  process.exit(1);
}

main();
