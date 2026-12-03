import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FirewallError } from "../../firewall/errors.js";
import type { InputFirewall } from "../../firewall/index.js";
import { causeChain, ToolError } from "../utils/errors.js";
import { extractContent, type ExtractScanResult } from "./extract/extract.js";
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

// ─── Input Firewall connection ───────────────────────────────────────────────
// The extracted content is sent to the Input Firewall (prompt-injection check) with
// source 'EXTERNAL'. BLOCK stops extracted page text from reaching the agent; otherwise the masked text is what the agent gets.

export interface ExtractRuntime {
  /** The Input Firewall instance (may be built lazily by the host on first use). */
  readonly getFirewall: () => Pick<InputFirewall, "run">;
  /** The current call's user and chat session. */
  readonly getScope: () => { readonly userId: string; readonly sessionId: string };
}

let runtime: ExtractRuntime | undefined;

export function configureExtractRuntime(configured: ExtractRuntime): void {
  runtime = configured;
}

/** Test-only reset for isolation between node:test cases. */
export function resetExtractRuntimeForTests(): void {
  runtime = undefined;
}

export type FirewallLogLevel = "error" | "warn" | "info";

/**
 * One structured stderr line in the same shape as defineTool's error log (stdout carries the MCP
 * protocol): level, tool, event, correlation id and the full cause chain. Never logs page content.
 */
export function logExtractFirewallEvent(
  level: FirewallLogLevel,
  event: string,
  fields: { promptId?: string; error?: unknown; detail?: Record<string, unknown> } = {},
): void {
  console.error(
    JSON.stringify({
      level,
      tool: "extract",
      event,
      ...(fields.promptId ? { promptId: fields.promptId } : {}),
      ...(fields.detail ?? {}),
      ...(fields.error === undefined ? {} : { causes: causeChain(fields.error) }),
    }),
  );
}

/**
 * Level for a failed firewall call: INVALID_INPUT means we sent a bad request (our bug) → error;
 * other FirewallErrors (worker crash, timeout, startup) are infrastructure → warn;
 * anything else (e.g. the firewall could not be built from config) is unexpected → error.
 */
export function firewallFailureLevel(error: unknown): FirewallLogLevel {
  if (error instanceof FirewallError) return error.code === "INVALID_INPUT" ? "error" : "warn";
  return "error";
}

/**
 * Builds the scan hook: sends one page's content to the Input Firewall as EXTERNAL and returns its masked text.
 * The promptId is passed to run(), so the firewall's own logs (keyed by promptId) match this tool's lines.
 */
export function createExtractScan(
  current: ExtractRuntime,
): (content: string) => Promise<ExtractScanResult | void> {
  return async (content) => {
    const promptId = randomUUID();

    let scope: { readonly userId: string; readonly sessionId: string };
    try {
      scope = current.getScope();
    } catch (error) {
      // No caller identity: the firewall cannot be called, so the unscanned pages are withheld.
      logExtractFirewallEvent("warn", "firewall_scan_skipped_no_identity", { promptId, error });
      throw new ToolError("EXTERNAL_SCAN_UNAVAILABLE", "The fetched content could not be safety-checked and was withheld.", { cause: error });
    }

    try {
      const result = await current.getFirewall().run({
        userId: scope.userId,
        sessionId: scope.sessionId,
        prompt: content,
        source: "EXTERNAL",
        promptId,
      });
      if (result.blocked || result.verdict === "BLOCK") {
        logExtractFirewallEvent("warn", "firewall_scan_blocked", {
          promptId,
          detail: { reasonCode: result.reasonCode, blockingStage: result.blockingStage },
        });
        return { blocked: true, blockReason: result.blockReason, reasonCode: result.reasonCode };
      }
      logExtractFirewallEvent("info", "firewall_scan_result", {
        promptId,
        detail: {
          verdict: result.verdict, reasonCode: result.reasonCode, injectionScore: result.injectionScore,
          flags: result.flags, placeholders: result.placeholders?.length ?? 0,
          inputChars: content.length, outputChars: result.sanitizedPrompt?.length ?? null, durationMs: result.durationMs,
        },
      });
      if (result.sanitizedPrompt === null) {
        // Not blocked but nothing safe to send on: withhold rather than pass the raw text.
        return { blocked: true, blockReason: null, reasonCode: "NO_SANITIZED_CONTENT" };
      }
      return {
        blocked: false,
        verdict: result.verdict === "SUSPICIOUS" ? "SUSPICIOUS" : "ALLOW",
        sanitizedContent: result.sanitizedPrompt,
      };
    } catch (error) {
      // Firewall unreachable or failed: unscanned external content never reaches the model.
      logExtractFirewallEvent(firewallFailureLevel(error), "firewall_scan_failed", { promptId, error });
      throw new ToolError("EXTERNAL_SCAN_UNAVAILABLE", "The fetched content could not be safety-checked and was withheld.", { cause: error });
    }
  };
}

export async function extract(args: z.infer<typeof ExtractSchema>, ctx: ToolContext = {}) {
  const pages = await extractContent(args.urls, {
    ...(args.max_pages === undefined ? {} : { maxPages: args.max_pages }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(runtime ? { scan: createExtractScan(runtime) } : {}),
  });
  // What goes back to the model. Page text is left out unless EXTRACT_LOG_OUTPUT=1 (it is the masked text).
  const withText = process.env.EXTRACT_LOG_OUTPUT === "1";
  logExtractFirewallEvent("info", "extract_output", {
    detail: {
      pages: pages.map((p, i) => ({
        page: i + 1, url: p.url, sourceType: p.sourceType, title: p.title, chars: p.content.length,
        truncated: p.truncated, firewall: p.firewall ?? "OK", ...(withText ? { content: p.content } : {}),
      })),
    },
  });
  return pages;
}
