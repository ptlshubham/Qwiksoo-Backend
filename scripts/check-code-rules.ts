import fs from "fs";
import path from "path";
import { lineOf, listFiles, relative, ROOT, stripComments } from "./lib/source-files";

/**
 * npm run check:code-rules
 *
 * The CLAUDE.md / SECURITY_RULES.md rules that a pattern match can enforce. Comments are
 * ignored, so a rule may be written in one. Each rule says why; fix the code, do not add an
 * exception, unless the exception is the one place the rule is implemented.
 */

interface Rule {
  id: string;
  why: string;
  pattern: RegExp;
  appliesTo: (rel: string) => boolean;
  except?: string[];
}

const anyTs = () => true;
const isApiFile = (rel: string) => rel.endsWith("-api.ts");
const isHandlerFile = (rel: string) => rel.endsWith("-handler.ts");
const isRouteFile = (rel: string) => rel.startsWith("src/routes/");

const RULES: Rule[] = [
  {
    id: "tenant-from-request",
    why: "companyId comes from currentUser(req).companyId, or req.validatedCompanyId after validateCompanyAccess - never from the request (SECURITY_RULES.md §3)",
    pattern: /\breq\??\.(body|query|params)\??\.companyId\b|\{[^}]*\bcompanyId\b[^}]*\}\s*=\s*req\??\.(body|query|params)\b|\breq\??\.(body|query|params)\??\[\s*["'`]companyId["'`]\s*\]/,
    appliesTo: anyTs,
    except: ["src/middleware/company-access.middleware.ts"],
  },
  {
    id: "optional-auth",
    why: "there is no optional authentication in this project - it authorises nothing (SECURITY_RULES.md §2)",
    pattern: /optionalAuth/i,
    appliesTo: anyTs,
  },
  {
    id: "unverified-jwt",
    why: "jwt.decode does not check the signature - use the verify functions in services/",
    pattern: /\bjwt\.decode\s*\(/,
    appliesTo: anyTs,
  },
  {
    id: "raw-sql-unsafe",
    why: "$queryRawUnsafe / $executeRawUnsafe build SQL from strings - use the tagged $queryRaw`...`",
    pattern: /\$(queryRawUnsafe|executeRawUnsafe)\b/,
    appliesTo: anyTs,
  },
  {
    id: "new-prisma-client",
    why: "import prisma from src/config/dbPrisma - one client, one pool",
    pattern: /\bnew\s+PrismaClient\s*\(/,
    appliesTo: anyTs,
    except: ["src/config/dbPrisma.ts"],
  },
  {
    id: "console",
    why: "log with utils/logger (it redacts credentials), not console",
    pattern: /\bconsole\.(log|info|warn|error|debug|trace)\s*\(/,
    appliesTo: anyTs,
  },
  {
    id: "prisma-in-api",
    why: "no Prisma in -api.ts files - data access belongs in the -handler.ts",
    pattern: /from\s+["'][^"']*config\/dbPrisma["']|from\s+["']@prisma\/client["']/,
    appliesTo: isApiFile,
  },
  {
    id: "express-in-handler",
    why: "no req / res in -handler.ts files - the route passes plain values in and sends the result",
    pattern: /from\s+["']express["']|\breq\.|\bres\./,
    appliesTo: isHandlerFile,
  },
  {
    id: "error-message-in-route",
    why: "routes and handlers throw typed errors (utils/api-errors.ts); an exception's message never goes to the client",
    pattern: /\b(err|error|e|ex)\.message\b/,
    appliesTo: isRouteFile,
  },
  {
    id: "try-catch-in-route",
    why: "Express 5 forwards thrown and rejected errors to the error handler - no per-route try/catch",
    pattern: /\btry\s*\{/,
    appliesTo: isRouteFile,
  },
];

function main(): void {
  const files = listFiles(path.join(ROOT, "src"), (file) => file.endsWith(".ts"));
  const problems: string[] = [];

  for (const file of files) {
    const rel = relative(file);
    const source = stripComments(fs.readFileSync(file, "utf8"));

    for (const rule of RULES) {
      if (!rule.appliesTo(rel) || rule.except?.includes(rel)) continue;
      const global = new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`);
      for (const match of source.matchAll(global)) {
        problems.push(`  ${rel}:${lineOf(source, match.index ?? 0)}  [${rule.id}]\n    ${rule.why}\n`);
      }
    }
  }

  if (problems.length === 0) {
    console.log(`✓ code rules: ${RULES.length} rule(s) hold across ${files.length} file(s).`);
    return;
  }

  console.error(`\n✗ code rules: ${problems.length} problem(s)\n`);
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

main();
