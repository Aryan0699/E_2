import { z } from "zod";
import { randomBytes } from "node:crypto";
import {
  processReferenceExpression,
  type DatabaseClient,
} from "../../tools/calculator_relational.js";
import { execute, queryOne } from "../../db/index.js";
import { ToolError, throwIfAborted } from "../utils/errors.js";
import type { ToolContext } from "../define_tool.js";

export const ReferenceCalculatorSchema = z.object({
  expression: z
    .string()
    .describe("Expression over reference names, e.g. (a+b)*c or a >= b"),
});

// Backed by the calculator_references table in core/data/app.db.
// Names are matched exactly (case-sensitive), as the calculator parses them.
// A cancelled call stops before the INSERT, so it never leaves an orphan row.
const createDb = (signal?: AbortSignal): DatabaseClient => ({
  fetch: async (ref) => {
    const row = queryOne<{ value: number }>(
      "SELECT value FROM calculator_references WHERE name = ?",
      [ref]
    );
    if (!row) {
      throw new ToolError("REFERENCE_NOT_FOUND", `Reference "${ref}" is not registered.`, {
        details: [{ field: "expression", issue: `unknown reference "${ref}"` }],
      });
    }
    return Number(row.value);
  },
  save: async (value) => {
    // Letters, digits and underscores only, so the calculator can parse it back.
    const name = "calc_" + randomBytes(8).toString("hex");
    throwIfAborted(signal);
    execute(
      "INSERT INTO calculator_references (name, value, created_at) VALUES (?, ?, ?)",
      [name, value, Date.now()]
    );
    return name;
  },
});

export async function referenceCalculator(
  args: z.infer<typeof ReferenceCalculatorSchema>,
  ctx: ToolContext = {}
) {
  return processReferenceExpression(args.expression, createDb(ctx.signal));
}
