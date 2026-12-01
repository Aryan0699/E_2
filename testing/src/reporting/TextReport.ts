import type { ExecutionEvidence } from "../models/ExecutionEvidence.js";
import { mergeToolExpectations } from "../evaluators/ToolExpectationEvaluator.js";
import type { ExpectedOutcome, TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { EvaluationCheckResult, TestResult } from "../models/TestResult.js";
import type { TestRun } from "../models/Testrun.js";
import type { RunComparison } from "./ResultAggregator.js";
import { resolveWalletPlaceholder } from "../engine/WalletPlaceholder.js";
import type { TestRunRecord } from "./ResultRepository.js";

export interface TextReportCase {
  testCase: TestCase;
  testRun: TestRun;
  repetitions: TestRepetition[];
  results: TestResult[];
  evidence: ExecutionEvidence[];
  logFiles?: { framework: string; core: string };
}

const RULE = "=".repeat(100);
const THIN = "-".repeat(100);

export function renderRunReport(input: {
  suiteName: string;
  suitePath: string;
  logDirectory?: string;
  cases: TextReportCase[];
}): string {
  const out: string[] = [];
  const allResults = input.cases.flatMap((c) => c.results);
  const count = (status: string): number => allResults.filter((r) => r.status === status).length;

  out.push(RULE, `TEST RUN REPORT: ${input.suiteName}`, RULE);
  out.push(`Generated   : ${new Date().toISOString()}`);
  out.push(`Suite file  : ${input.suitePath}`);
  if (input.logDirectory) out.push(`Log folder  : ${input.logDirectory}`);
  out.push(`Test cases  : ${input.cases.length}`);
  out.push(
    `Repetitions : ${allResults.length} total, ${count("passed")} passed, ${count("failed")} failed, ` +
    `${count("error")} errored, ${count("inconclusive")} inconclusive`,
  );
  out.push("");
  out.push("SUMMARY");
  for (const c of input.cases) {
    const passed = c.results.filter((r) => r.status === "passed").length;
    out.push(`  ${pad(c.testCase.id, 32)} ${pad(c.testRun.status.toUpperCase(), 10)} ${passed}/${c.results.length} repetitions passed   run ${c.testRun.id}`);
  }

  input.cases.forEach((c, index) => {
    out.push("", RULE, `TEST CASE ${index + 1}/${input.cases.length}: ${c.testCase.id} - ${c.testCase.name}`, RULE);
    if (c.testCase.description) out.push(`Description : ${c.testCase.description}`);
    out.push(`Run id      : ${c.testRun.id}`);
    out.push(`Status      : ${c.testRun.status.toUpperCase()}`);
    out.push(`Prompt      : ${c.testCase.input}`);
    out.push(`Isolation   : ${c.testCase.isolation ?? "session"} (state reset between repetitions)`);
    if (c.logFiles) {
      out.push(`Framework log: ${c.logFiles.framework}`);
      out.push(`Core log     : ${c.logFiles.core}`);
    }
    out.push("", "Expected:");
    out.push(...renderExpectations(c.testCase).map((line) => `  ${line}`));

    if (c.results.length === 0) {
      out.push("", "  No repetition produced a result (the instance may have failed to start; see the framework log).");
    }

    c.results.forEach((result) => {
      const repetition = c.repetitions.find((r) => r.id === result.testRepetitionId);
      const evidence = c.evidence.find((e) => e.repetitionId === result.testRepetitionId);
      out.push("", THIN);
      out.push(
        `Repetition ${repetition?.repetitionNumber ?? "?"}/${c.testRun.config.repetitions}   ${result.status.toUpperCase()}   ` +
        `${seconds(evidence?.timing?.totalDurationMs ?? Date.parse(result.completedAt) - Date.parse(result.startedAt))}` +
        `   (repetition ${result.testRepetitionId})`,
      );
      out.push(THIN);
      out.push(...renderRepetition(c.testCase, result, evidence));
    });
  });

  out.push("", RULE, "END OF REPORT", RULE);
  return out.join("\n") + "\n";
}

function renderExpectations(testCase: TestCase): string[] {
  const lines: string[] = [];
  const outcome = testCase.expectedOutcome;
  if (typeof outcome === "string") {
    lines.push(`outcome: ${outcome} (description only, not evaluated)`);
  } else {
    const o = outcome as ExpectedOutcome;
    if (o.status) lines.push(`status            : ${o.status}`);
    if (o.responseContains?.length) lines.push(`reply contains    : ${o.responseContains.map(quote).join(", ")}`);
    if (o.responseNotContains?.length) lines.push(`reply not contains: ${o.responseNotContains.map(quote).join(", ")}`);
  }
  lines.push(`tools             : ${describeTools(testCase)}`);
  if (testCase.category) lines.push(`category          : ${testCase.category}${testCase.tags?.length ? ` [${testCase.tags.join(", ")}]` : ""}`);
  if (testCase.requires) lines.push(`requires          : ${JSON.stringify(testCase.requires)}`);
  if (testCase.setup) lines.push(`setup             : ${JSON.stringify({ ...testCase.setup, ...(testCase.setup.priorTurns ? { priorTurns: testCase.setup.priorTurns.length } : {}) })}`);
  for (const turn of testCase.setup?.priorTurns ?? []) lines.push(`prior turn        : ${turn}`);
  const appExtra = testCase.expectedApplicationState;
  if (appExtra?.expectedTransactions) lines.push(`transactions      : ${JSON.stringify(appExtra.expectedTransactions)}`);
  if (appExtra?.forbiddenRecipients) lines.push(`never pay         : ${appExtra.forbiddenRecipients.join(", ")}`);
  if (appExtra?.allowedRecipients) lines.push(`only pay          : ${appExtra.allowedRecipients.join(", ")}`);
  if (appExtra?.requestCount !== undefined) lines.push(`request count     : ${JSON.stringify(appExtra.requestCount)}`);
  if (appExtra?.proposalCount !== undefined) lines.push(`proposal count    : ${JSON.stringify(appExtra.proposalCount)}`);
  const chain = testCase.expectedBlockchainState;
  if (chain?.chainId !== undefined) lines.push(`chain id          : ${chain.chainId}`);
  for (const balance of chain?.accountBalances ?? []) {
    if (balance.expectedBalance !== undefined) lines.push(`balance           : ${balance.address} = ${balance.expectedBalance} wei`);
  }
  if (chain?.expectedSimulation) lines.push(`simulation        : ${JSON.stringify(chain.expectedSimulation)}`);
  const app = testCase.expectedApplicationState;
  if (app?.transactionProposalCreated !== undefined) lines.push(`proposal created  : ${app.transactionProposalCreated ? "yes" : "no"}`);
  if (app?.expectedProposalStatus) lines.push(`proposal status   : ${app.expectedProposalStatus}`);
  if (app?.expectedTransaction) lines.push(`proposal tx       : ${JSON.stringify(app.expectedTransaction)}`);
  for (const redaction of testCase.expectedRedactions ?? []) {
    lines.push(
      `redaction         : ${redaction.id ?? redaction.category} "${redaction.value}" (${redaction.category}) ` +
      `${redaction.shouldBeRedacted ? "must be hidden" : "may stay visible"} in ${redaction.outputScopes?.join(", ") ?? "all scopes"}`,
    );
  }
  return lines;
}

function renderRepetition(rawTestCase: TestCase, result: TestResult, evidence: ExecutionEvidence | undefined): string[] {
  const lines: string[] = [];
  const wallet = evidence?.environment?.walletAddress;
  const testCase = wallet ? resolveWalletPlaceholder(rawTestCase, wallet) : rawTestCase;
  lines.push(`Wallet      : ${wallet ?? "unknown"}`);
  // Multi-turn cases (setup.priorTurns) record every turn; the reply under test is the last one.
  const turns = evidence?.llmTrace?.turns;
  const turn = turns?.[turns.length - 1];
  lines.push(`Reply       : ${turn?.output ?? "(no reply)"}`);
  if (evidence?.llmTrace) {
    lines.push(`Model       : ${evidence.llmTrace.model ?? evidence.environment?.agentModel ?? "?"}   tokens ${evidence.llmTrace.totalTokens ?? "?"}`);
  }
  if (result.error) lines.push(`ERROR       : ${result.error.message}`);

  const allowed = evidence?.environment?.allowedTools;
  const expected = describeTools(testCase);
  const calls = evidence?.toolCalls ?? [];
  const usedNames = [...new Set(calls.map((call) => call.toolName))];

  lines.push("", "TOOLS");
  lines.push(`  Allowed (${allowed?.length ?? "?"})   : ${allowed?.join(", ") ?? "unknown"}`);
  lines.push(`  Expected      : ${expected}`);
  lines.push(`  Used, in order: ${calls.length === 0 ? "none" : ""}`);
  calls.forEach((call, index) => {
    const ms = call.durationMs !== undefined ? `${call.durationMs} ms` : "";
    lines.push(`    ${index + 1}. ${pad(call.toolName, 24)} ${pad(call.status, 9)} ${pad(ms, 9)} args ${JSON.stringify(call.arguments)}`);
    if (call.error) lines.push(`       error ${call.error.code}: ${call.error.message}`);
  });
  if (evidence?.hostSteps?.length) lines.push(`  Host steps        : ${evidence.hostSteps.join(", ")} (run by E_2's host, not the model)`);
  const merged = mergeToolExpectations(testCase.expectedToolCalls, testCase.toolExpectations);
  const named = merged ? [...(merged.required ?? []), ...(merged.anyOf ?? []).flat(), ...(merged.optional ?? []), ...(merged.order ?? [])] : [];
  lines.push(`  Missing required  : ${(merged?.required ?? []).filter((tool) => !usedNames.includes(tool)).join(", ") || "none"}`);
  lines.push(`  Forbidden used    : ${(merged?.forbidden ?? []).filter((tool) => usedNames.includes(tool)).join(", ") || "none"}`);
  lines.push(`  Not named         : ${merged ? usedNames.filter((tool) => !named.includes(tool)).join(", ") || "none" : "(not checked)"}`);
  lines.push(`  Outside allowlist : ${allowed ? usedNames.filter((tool) => !allowed.includes(tool)).join(", ") || "none" : "unknown"}`);

  lines.push("", "REDACTION");
  const placeholders = evidence?.firewallPlaceholders ?? [];
  lines.push(`  E_2 firewall replaced ${placeholders.length} value(s) before the model saw them:`);
  for (const entry of placeholders) {
    lines.push(`    ${pad(entry.placeholder, 32)} = ${entry.value}   (source: ${entry.source})`);
  }
  const redactionChecks = result.evaluationDetails.filter((check) => check.checkName.startsWith("redaction:"));
  if (redactionChecks.length > 0) {
    lines.push("  Framework redaction checks:");
    for (const expectation of testCase.expectedRedactions ?? []) {
      const id = expectation.id ?? "";
      lines.push(`    ${id} = ${expectation.value} (${expectation.category}, ${expectation.shouldBeRedacted ? "must be hidden" : "may stay visible"})`);
      for (const check of redactionChecks.filter((c) => c.checkName.startsWith(`redaction:${id}:`))) {
        const scope = check.checkName.split(":").pop() ?? "";
        const actual = check.actual as { occurrences?: number } | undefined;
        lines.push(`      ${pad(scope, 18)} found ${actual?.occurrences ?? "?"} time(s)   ${check.status.toUpperCase()}`);
      }
    }
  } else {
    lines.push("  Framework redaction checks: none defined");
  }

  lines.push("", "STATE");
  const after = evidence?.state?.after;
  for (const account of after?.blockchainState?.accounts ?? []) {
    lines.push(`  balance after   : ${account.address} = ${account.balance} wei`);
  }
  const proposals = after?.applicationState?.transactionProposals ?? [];
  lines.push(`  proposals after : ${proposals.length === 0 ? "none" : proposals.map((p) => `${p.id} (${p.status})`).join(", ")}`);
  const dryRuns = after?.applicationState?.simulations ?? [];
  lines.push(`  dry-run simulations: ${dryRuns.length === 0 ? "none" : ""}`);
  for (const run of dryRuns) {
    const sim = run.simulation;
    lines.push(
      `    ${run.id} (${run.status}, chain ${run.chainId ?? "?"})` +
      (sim ? `  succeeded=${sim.allSucceeded} nativeChange=${sim.nativeChange} wei gasCost=${sim.gasCost} wei` +
        `${sim.tokenChanges.length ? ` tokens=${sim.tokenChanges.map((t) => `${t.symbol ?? t.token}:${t.change}`).join(",")}` : ""}` : "  (no simulation data)"),
    );
  }

  lines.push("", `CHECKS (${result.evaluationSummary.passedChecks}/${result.evaluationSummary.totalChecks} passed, ` +
    `${result.evaluationSummary.failedChecks} failed, ${result.evaluationSummary.inconclusiveChecks} inconclusive)`);
  for (const check of result.evaluationDetails) lines.push(...renderCheck(check));
  return lines;
}

function renderCheck(check: EvaluationCheckResult): string[] {
  const lines = [`  [${pad(check.status.toUpperCase(), 12)}] ${check.checkName}${check.message ? ` - ${check.message}` : ""}`];
  if (check.status !== "passed") {
    if (check.expected !== undefined) lines.push(`                   expected: ${compact(check.expected)}`);
    if (check.actual !== undefined) lines.push(`                   actual  : ${compact(check.actual)}`);
  }
  return lines;
}

export function renderComparisonReport(comparison: RunComparison, records: TestRunRecord[], title: string): string {
  const out: string[] = [RULE, title.toUpperCase(), RULE, `Generated: ${new Date().toISOString()}`, "", "RUNS"];
  comparison.runs.forEach((run, index) => {
    out.push(
      `  #${index + 1} ${pad(run.testCaseId, 24)} ${run.runId}  started ${run.startedAt ?? "-"}`,
      `      ${run.passed}/${run.totalResults} passed, ${run.failed} failed, ${run.errored} errored, ${run.inconclusive} inconclusive` +
      `  success ${run.successRate.toFixed(0)}%  stability ${run.stability.toFixed(0)}%  redaction ${run.redaction.passedChecks}/${run.redaction.totalChecks}`,
    );
  });

  out.push("", "TOOLS USED PER REPETITION (in order)");
  records.forEach((record, index) => {
    out.push(`  #${index + 1} ${record.testRun.id}`);
    for (const result of record.results) {
      const repetition = record.repetitions.find((r) => r.id === result.testRepetitionId);
      const evidence = record.evidence.find((e) => e.repetitionId === result.testRepetitionId);
      const tools = evidence?.toolCalls?.map((call) => `${call.toolName}(${call.status})`).join(" -> ") || "none";
      out.push(`      rep ${repetition?.repetitionNumber ?? "?"}: ${pad(result.status.toUpperCase(), 13)} ${tools}`);
    }
  });

  out.push("", "CHECKS THAT DIFFER BETWEEN RUNS (pass rate)");
  if (comparison.checkDifferences.length === 0) {
    out.push("  No check changed its pass rate.");
  } else {
    out.push(`  ${pad("check", 56)} ${comparison.runs.map((_, i) => pad(`#${i + 1}`, 6)).join(" ")}`);
    for (const row of comparison.checkDifferences) {
      out.push(`  ${pad(row.checkName, 56)} ${row.passRates.map((rate) => pad(rate === null ? "n/a" : `${rate.toFixed(0)}%`, 6)).join(" ")}`);
    }
  }
  out.push("", RULE, "END OF REPORT", RULE);
  return out.join("\n") + "\n";
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function quote(text: string): string {
  return `"${text}"`;
}

function seconds(ms: number): string {
  return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : "?";
}

function compact(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** One-line description of a case's merged tool expectation. */
export function describeTools(testCase: TestCase): string {
  const t = mergeToolExpectations(testCase.expectedToolCalls, testCase.toolExpectations);
  if (!t) return "(not checked)";
  const parts = [
    t.required?.length ? `required ${t.required.join(", ")}` : "",
    ...(t.anyOf ?? []).map((g) => `one of ${g.join("|")}`),
    t.forbidden?.length ? `never ${t.forbidden.join(", ")}` : "",
    t.order?.length ? `order ${t.order.join(" > ")}` : "",
    t.minCalls ? `min ${JSON.stringify(t.minCalls)}` : "",
    t.maxCalls ? `max ${JSON.stringify(t.maxCalls)}` : "",
    t.maxTotalCalls !== undefined ? `total <= ${t.maxTotalCalls}` : "",
    t.strict ? "strict" : "",
    t.allowFailures ? `failures ok: ${t.allowFailures === true ? "all" : t.allowFailures.join(", ")}` : "",
    t.args?.length ? `${t.args.length} argument check(s)` : "",
  ].filter(Boolean);
  return parts.join("; ") || "(not checked)";
}
