import type { RequestHandler } from "express";
import type { ZodError, ZodType } from "zod";

/**
 * Validates params, query and body with zod and REPLACES them with the parsed output.
 *
 * Replacing matters: zod strips keys the schema does not declare, so a body carrying
 * `companyId`, `isOwner` or `roleId` that the schema does not list never reaches the handler.
 * The schema is the field allow-list - do not spread the raw request into a Prisma call.
 *
 * Every route that reads params, query or body uses this (CLAUDE.md §1). In the route, cast
 * to the schema's type: `req.body as CreateUserBody`.
 */

type Location = "params" | "query" | "body";

type Schemas = Partial<Record<Location, ZodType>>;

/** First issue as a sentence the portal can show, e.g. "First name: Required". */
function firstIssueMessage(error: ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid request";
  const field = [...issue.path].reverse().find((part): part is string => typeof part === "string");
  if (!field) return issue.message;
  const words = field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}: ${issue.message}`;
}

export const validate =
  (schemas: Schemas): RequestHandler =>
  (req, res, next) => {
    const failures: Array<{ location: Location; error: ZodError }> = [];

    for (const location of ["params", "query", "body"] as const) {
      const schema = schemas[location];
      if (!schema) continue;

      const parsed = schema.safeParse(req[location]);
      if (!parsed.success) {
        failures.push({ location, error: parsed.error });
        continue;
      }

      // Express 5 exposes req.query as a getter; an own property shadows it. Same for all three,
      // so the parsed output is what every later middleware and the handler see.
      Object.defineProperty(req, location, { value: parsed.data, writable: true, configurable: true, enumerable: true });
    }

    if (failures.length > 0) {
      res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: firstIssueMessage(failures[0].error),
        errors: failures.flatMap(({ location, error }) =>
          error.issues.map((issue) => ({ location, path: issue.path.map(String).join("."), message: issue.message }))
        ),
        requestId: req.requestId,
      });
      return;
    }

    next();
  };
