import type { Request, Response, NextFunction, RequestHandler } from "express";
import type { ZodSchema } from "zod";

// Tiny zod-based request validator. Picks one of body/query/params to
// validate (most endpoints only need one), runs the schema, and on
// success replaces the request slot with the parsed value so downstream
// handlers see normalised data (zod coerces + defaults). Failures
// return a 400 with the issue list — never a 500.
export function validate(
  schema: ZodSchema<any>,
  slot: "body" | "query" | "params" = "body"
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse((req as any)[slot]);
    if (!result.success) {
      res.status(400).json({
        message: "Invalid request",
        issues: result.error.issues.map((i) => ({
          path: i.path.join("."),
          code: i.code,
          message: i.message,
        })),
      });
      return;
    }
    // Object.assign so we don't trip Express's getter-only `query`
    // accessor on some setups; works for body + params unconditionally.
    (req as any)[slot] = result.data;
    next();
  };
}
