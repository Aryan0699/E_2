// define_tool.ts
// Wraps a plain async function as an MCP tool. Every tool goes through here,
// which is what keeps success and error results uniform.

import { randomUUID } from "node:crypto";
import type { z, ZodRawShape } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { toToolError } from "./utils/errors.js";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  run: (args: any) => Promise<CallToolResult>;
}

export function defineTool<S extends ZodRawShape, R>(def: {
  name: string;
  description: string;
  inputSchema: S;
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<R>;
}): ToolDef {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    run: async (args) => {
      try {
        const result = await def.handler(args);
        const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        return { content: [{ type: "text", text }] };
      } catch (e) {
        const err = toToolError(e);
        const error = err.toPayload();

        // Full detail goes to the server log (stderr only: stdout carries the protocol)
        console.error(
          JSON.stringify({
            level: err.code === "INTERNAL_ERROR" ? "error" : "warn",
            tool: def.name,
            requestId: randomUUID(),
            ...error,
            cause: err.cause instanceof Error ? (err.cause.stack ?? err.cause.message) : err.cause,
          })
        );

        // Only the safe payload goes to the client
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }],
          structuredContent: { error },
        };
      }
    },
  };
}
