import { z } from "zod";
import {
  processReferenceExpression,
  type DatabaseClient,
} from "../../tools/calculator_relational.js";
import { ToolError } from "../utils/errors.js";

export const ReferenceCalculatorSchema = z.object({
  expression: z
    .string()
    .describe("Expression over reference names, e.g. (a+b)*c or a >= b"),
});

// Placeholder until a real database exists. Swap this object later.
const db: DatabaseClient = {
  fetch: async () => {
    throw new ToolError("INTERNAL_ERROR", "Reference database not connected yet");
  },
  save: async () => {
    throw new ToolError("INTERNAL_ERROR", "Reference database not connected yet");
  },
};

export async function referenceCalculator(
  args: z.infer<typeof ReferenceCalculatorSchema>
) {
  return processReferenceExpression(args.expression, db);
}