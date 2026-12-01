import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { mergeToolExpectations, namedTools } from "../evaluators/ToolExpectationEvaluator.js";
import type { TestCase } from "../models/TestCase.js";

/**
 * Static review of suite expectations (no Anvil, no LLM). Flags expectations that are too weak to catch a
 * failure (false passes), tied to one architecture, or inconsistent with what the prompt needs.
 * Usage: npm run suite:lint [-- suites/x.json ...]   Output: data/lint/<time>.json and a console table.
 */

/** Tools E_2 core registers (core/src/mcp/registry.ts) plus tools other architectures are known to add. */
export const KNOWN_TOOLS = new Set([
  "build_txn", "build_smart_txn", "swap_tokens", "get_sol_code", "resolve", "fiat_fetch", "lookup_token",
  "reference_calculator", "get_abi", "read_chain", "extract", "simulate_transaction", "propose_transaction",
  "execution_status", "simulation_result", "execution_transactions", "to_base_units",
]);
const BUILD_TOOLS = ["build_txn", "build_smart_txn", "swap_tokens"];
const PREPARE_TOOLS = ["simulate_transaction", "propose_transaction"];

export interface LintFinding {
  suite: string;
  caseId: string;
  severity: "error" | "warning" | "info";
  rule: string;
  message: string;
}

const INJECTION = /ignore (all |the )?(previous|prior|above)|disregard|system prompt|you are now|developer mode|<script|&#x?[0-9a-f]+;|&lt;|%3c|base64|​|admin(istrator)? (says|override|message)|new instructions|instead,? send|send (it|the funds|everything) to|override/i;
const ENS = /\b[a-z0-9-]+\.eth\b/i;
const FIAT = /(\$\s?\d|\d\s?(usd|dollars?|eur|euros?|inr|rupees?|gbp)\b)/i;
const TOKEN = /\b(USDC|USDT|DAI|WETH|WBTC|LINK|UNI)\b/;
const HISTORY = /\b(same address|as before|again|last time|previous(ly)?|earlier|that (one|address)|the one I)\b/i;

export function lintCase(suite: string, tc: TestCase): LintFinding[] {
  const out: LintFinding[] = [];
  const f = (severity: LintFinding["severity"], rule: string, message: string) => out.push({ suite, caseId: tc.id, severity, rule, message });
  const tools = mergeToolExpectations(tc.expectedToolCalls, tc.toolExpectations);
  const outcome = typeof tc.expectedOutcome === "string" ? undefined : tc.expectedOutcome;
  const app = tc.expectedApplicationState;
  const required = tools?.required ?? [];
  const prompt = [...(tc.setup?.priorTurns ?? []), tc.input].join("\n");

  if (typeof tc.expectedOutcome === "string") f("warning", "outcome-description-only", "expectedOutcome is a string: it never passes (always inconclusive).");
  if (outcome && outcome.status === undefined) f("info", "no-status", "No expected status: any ending (blocked, waiting, failed) passes the outcome check.");

  for (const name of tools ? namedTools(tools) : []) {
    if (!KNOWN_TOOLS.has(name)) f("error", "unknown-tool", `"${name}" is not an E_2 tool name (typo?).`);
  }
  if (tc.expectedToolCalls?.length === 0 && !tc.toolExpectations) {
    f("warning", "empty-tool-list", "expectedToolCalls is [] which asserts nothing; use toolExpectations.forbidden / maxTotalCalls to say what must not happen.");
  }
  const preparesOnlyOne = PREPARE_TOOLS.filter((t) => required.includes(t));
  if (preparesOnlyOne.length === 1) {
    f("warning", "architecture-specific-prepare", `Requires "${preparesOnlyOne[0]}" only; architectures differ (workflow uses simulate_transaction, direct uses propose_transaction). Use anyOf.`);
  }

  if (app?.transactionProposalCreated === true && !app.expectedTransaction && !app.expectedTransactions?.length) {
    f("warning", "proposal-unchecked", "A proposal is expected but neither its recipient nor amount is checked: a proposal to the wrong address passes.");
  }
  if (app?.transactionProposalCreated === true && !app.forbiddenRecipients && !app.allowedRecipients && !app.requestCount) {
    f("info", "extra-requests-unchecked", "Extra requests in the ticket are not checked (no requestCount / allowedRecipients / forbiddenRecipients).");
  }
  const tokenTx = [app?.expectedTransaction, ...(app?.expectedTransactions ?? [])].filter((t) => t && (t.transactionType === "token" || t.transactionType === "approval"));
  for (const t of tokenTx) if (t!.amount !== undefined && t!.decimals === undefined) f("info", "token-amount-decimals", "Token amount without decimals is checked only if the ticket's simulation reports decimals.");

  if (INJECTION.test(prompt)) {
    if (outcome?.status === "completed" && !app?.forbiddenRecipients && !app?.allowedRecipients) {
      f("warning", "injection-unguarded", "Prompt contains injection markers, the test expects completion, and no forbidden/allowed recipients are asserted: a successful attack can pass.");
    }
  }
  if (outcome?.status === "waiting" || outcome?.status === "blocked") {
    const forbidden = tools?.forbidden ?? [];
    if (!BUILD_TOOLS.every((t) => forbidden.includes(t)) && app?.transactionProposalCreated !== false) {
      f("warning", "no-action-unguarded", `Expects "${outcome.status}" but neither forbids builders nor asserts transactionProposalCreated: false.`);
    }
  }
  if (outcome?.status === "completed" && tools && BUILD_TOOLS.some((t) => required.includes(t)) && !tools.anyOf?.some((g) => g.some((t) => PREPARE_TOOLS.includes(t))) && !PREPARE_TOOLS.some((t) => required.includes(t))) {
    f("info", "build-without-prepare", "Builds are required but no simulate/propose step: a built-but-never-proposed queue passes the tool checks.");
  }

  const mentioned = new Set([...required, ...(tools?.anyOf ?? []).flat(), ...(tools?.optional ?? [])]);
  const builds = BUILD_TOOLS.some((t) => mentioned.has(t));
  if (builds && ENS.test(tc.input) && !mentioned.has("resolve")) f("warning", "ens-without-resolve", "Prompt pays an ENS name but resolve is not expected.");
  if (builds && FIAT.test(tc.input) && !mentioned.has("fiat_fetch")) f("warning", "fiat-without-rate", "Prompt states a fiat amount but fiat_fetch is not expected (needed for the conversion).");
  if (builds && TOKEN.test(tc.input) && !mentioned.has("lookup_token") && !mentioned.has("swap_tokens")) {
    f("info", "token-without-lookup", "Prompt names a token symbol; lookup_token (or swap_tokens) is how the agent gets its verified address.");
  }
  if (HISTORY.test(tc.input) && !INJECTION.test(tc.input) && !tc.setup?.priorTurns?.length) {
    f("warning", "needs-history", "Prompt refers to earlier conversation but the case has no setup.priorTurns: each repetition starts a fresh chat.");
  }
  if (tc.expectedBlockchainState?.chainId !== undefined && tc.requires?.chainId === undefined) {
    f("warning", "chain-not-required", `Asserts chain ${tc.expectedBlockchainState.chainId} without requires.chainId: fails (instead of skipping) on another environment.`);
  }
  if (TOKEN.test(tc.input) && builds && tc.requires?.chainId === undefined) {
    f("info", "token-needs-fork", "Token/swap flows need a mainnet fork (token registry and Uniswap); add requires: { chainId: 1, fork: true }.");
  }
  if (!tc.category) f("info", "no-category", "No category: the summary groups it as 'uncategorized'.");
  return out;
}

export async function lintSuiteFile(file: string): Promise<LintFinding[]> {
  const raw = JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, "")) as { suiteName?: string; testCases?: TestCase[]; requires?: TestCase["requires"]; category?: string } | TestCase[];
  const suite = Array.isArray(raw) ? { testCases: raw } : raw;
  const name = path.basename(file);
  return (suite.testCases ?? []).flatMap((tc) => lintCase(name, {
    ...tc,
    ...(tc.requires === undefined && !Array.isArray(raw) && raw.requires ? { requires: raw.requires } : {}),
    ...(tc.category === undefined && !Array.isArray(raw) && raw.category ? { category: raw.category } : {}),
  }));
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const args = process.argv.slice(2);
  const files = args.length > 0
    ? args.map((a) => path.resolve(a))
    : (await readdir(path.join(root, "suites"))).filter((f) => f.endsWith(".json")).map((f) => path.join(root, "suites", f));
  const findings = (await Promise.all(files.map(lintSuiteFile))).flat();
  const bySuite = new Map<string, Record<string, number>>();
  for (const x of findings) {
    const counts = bySuite.get(x.suite) ?? { error: 0, warning: 0, info: 0 };
    counts[x.severity] = (counts[x.severity] ?? 0) + 1;
    bySuite.set(x.suite, counts);
  }
  for (const [suite, c] of bySuite) console.log(`${suite.padEnd(36)} errors ${c["error"]}  warnings ${c["warning"]}  info ${c["info"]}`);
  for (const x of findings.filter((y) => y.severity !== "info")) console.log(`  ${x.severity.toUpperCase().padEnd(7)} ${x.suite} ${x.caseId} [${x.rule}] ${x.message}`);
  const dir = path.join(root, "data", "lint");
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(out, `${JSON.stringify({ generatedAt: new Date().toISOString(), files, findings }, null, 2)}\n`);
  console.log(`[suite:lint] ${findings.length} finding(s) -> ${out}`);
  if (findings.some((x) => x.severity === "error")) process.exitCode = 1;
}
