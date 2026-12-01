import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FirewallError } from "../../firewall/errors.js";
import type { InputFirewall } from "../../firewall/index.js";
import { causeChain } from "../utils/errors.js";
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
// source 'EXTERNAL'. The firewall is only called through its public run(). A BLOCK verdict
// stops extract from returning any page (CONTENT_BLOCKED); ALLOW and SUSPICIOUS return the pages.
// If the firewall cannot be reached the scan is skipped and the pages are still returned.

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
 * Builds the scan hook: sends the concatenated page content to the Input Firewall as EXTERNAL.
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
      // No caller identity: the firewall cannot be called; the pages are still returned.
      logExtractFirewallEvent("warn", "firewall_scan_skipped_no_identity", { promptId, error });
      return;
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
        // Metadata only: never the page content.
        logExtractFirewallEvent("warn", "firewall_scan_blocked", {
          promptId,
          detail: { reasonCode: result.reasonCode, blockingStage: result.blockingStage },
        });
        return { blocked: true, blockReason: result.blockReason, reasonCode: result.reasonCode };
      }
      return { blocked: false };
    } catch (error) {
      // Firewall unreachable or failed: the pages are still returned.
      logExtractFirewallEvent(firewallFailureLevel(error), "firewall_scan_failed", { promptId, error });
    }
  };
}

export async function extract(args: z.infer<typeof ExtractSchema>, ctx: ToolContext = {}) {
  return extractContent(args.urls, {
    ...(args.max_pages === undefined ? {} : { maxPages: args.max_pages }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(runtime ? { scan: createExtractScan(runtime) } : {}),
  });
}
