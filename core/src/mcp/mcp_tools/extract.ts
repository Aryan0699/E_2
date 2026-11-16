import { z } from "zod";
import { extractContent } from "../../tools/extract/extract.js";
import type { ToolContext } from "../define_tool.js";

export const ExtractSchema = z.object({
  urls: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(5)
    .describe("1 to 5 http(s) URLs to read."),
  max_pages: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe("Maximum pages to read in total, including linked pages on the same site. Defaults to 3."),
});

export async function extract(args: z.infer<typeof ExtractSchema>, ctx: ToolContext = {}) {
  return extractContent(args.urls, {
    ...(args.max_pages === undefined ? {} : { maxPages: args.max_pages }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}
