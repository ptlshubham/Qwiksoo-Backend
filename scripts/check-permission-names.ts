import fs from "fs";
import path from "path";
import { lineOf, listFiles, relative, ROOT, stripComments } from "./lib/source-files";

/**
 * npm run check:permission-names
 *
 * A permission name that is not in the database denies everyone, forever. This reads every
 * requireAdminPermission("...") / requireAnyAdminPermission([...]) in src/ and fails when a name
 * is not in src/db/seed-data/admin-permissions.json, or is not a string literal (which it could not check).
 *
 * It also checks the JSON itself: no duplicates, and names shaped `<module>.<resource>.<action>`.
 */

interface PermissionSet {
  seedFile: string;
  /** admin-permissions.json groups permissions under { module, permissions }. */
  grouped?: boolean;
  middlewareFile: string;
  call: RegExp;
}

const SETS: PermissionSet[] = [
  {
    seedFile: path.join(ROOT, "src", "db", "seed-data", "admin-permissions.json"),
    grouped: true,
    middlewareFile: "src/middleware/platform-auth.middleware.ts",
    call: /\brequire(Any)?AdminPermission\s*\(/g,
  },
];
const NAME_SHAPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

interface Problem {
  file: string;
  line: number;
  message: string;
}

function checkSet(set: PermissionSet, problems: Problem[]): { used: number; known: number } {
  const seedRel = relative(set.seedFile);

  const raw = JSON.parse(fs.readFileSync(set.seedFile, "utf8")) as unknown[];
  const entries: Array<{ name?: unknown; description?: unknown }> = [];
  for (const item of raw) {
    if (!set.grouped) {
      entries.push(item as { name?: unknown; description?: unknown });
      continue;
    }
    const group = item as { module?: unknown; permissions?: unknown };
    if (typeof group.module !== "string" || !Array.isArray(group.permissions)) {
      problems.push({ file: seedRel, line: 0, message: `module entry needs module and permissions: ${JSON.stringify(item).slice(0, 120)}` });
      continue;
    }
    for (const permission of group.permissions as Array<{ name?: unknown; description?: unknown }>) {
      if (typeof permission.name === "string" && !permission.name.startsWith(`${group.module}.`)) {
        problems.push({ file: seedRel, line: 0, message: `"${permission.name}" is listed under module "${group.module}"` });
      }
      entries.push(permission);
    }
  }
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
    if (rel === set.middlewareFile) continue;
    const source = stripComments(fs.readFileSync(file, "utf8"));

    for (const call of source.matchAll(set.call)) {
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
        problems.push({ file: rel, line, message: "requireAnyAdminPermission takes an array of string literals" });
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

  return { used, known: known.size };
}

function main(): void {
  const problems: Problem[] = [];
  const counts = SETS.map((set) => checkSet(set, problems));

  if (problems.length === 0) {
    const used = counts.reduce((sum, c) => sum + c.used, 0);
    const known = counts.reduce((sum, c) => sum + c.known, 0);
    console.log(`✓ permission names: ${used} use(s) checked against ${known} seeded permission(s).`);
    return;
  }

  console.error(`\n✗ permission names: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`  ${p.file}${p.line ? `:${p.line}` : ""}\n    ${p.message}\n`);
  console.error("See docs/permissions/ADDING_A_PERMISSION.md.\n");
  process.exit(1);
}

main();
