import fs from "fs";
import path from "path";

/** Shared by the check-*.ts scripts. Paths are relative to the repo root, forward slashes. */

export const ROOT = process.cwd();

export function listFiles(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

export const relative = (file: string): string => path.relative(ROOT, file).split(path.sep).join("/");

export const lineOf = (source: string, index: number): number => source.slice(0, index).split("\n").length;

/**
 * Blanks out comments, keeping every newline so line numbers stay right. A rule written in a
 * comment ("never read req.body.companyId") must not trip the check that enforces it.
 * String contents are kept: `"https://..."` is not a comment.
 */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}
