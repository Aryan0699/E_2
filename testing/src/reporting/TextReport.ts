import type { ExecutionEvidence } from "../models/ExecutionEvidence.js";
import { mergeToolExpectations } from "../evaluators/ToolExpectationEvaluator.js";
import type { ExpectedOutcome, TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { EvaluationCheckResult, TestResult } from "../models/TestResult.js";
import type { TestRun } from "../models/Testrun.js";
import type { RunComparison } from "./ResultAggregator.js";
import { resolveWalletPlaceholder } from "../engine/WalletPlaceholder.js";
import type { TestRunRecord } from "./ResultRepository.js";
import { readTurnTimelines, type FirewallInfo, type TurnTimeline } from "./CoreLogTimeline.js";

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
  /** E_2 chat runtime under test (TEST_AGENT_RUNTIME); unset = core/.env default. */
  agentRuntime?: string;
  cases: TextReportCase[];
}): string {
  const out: string[] = [];
  const allResults = input.cases.flatMap((c) => c.results);
  const count = (status: string): number => allResults.filter((r) => r.status === status).length;

  out.push(RULE, `TEST RUN REPORT: ${input.suiteName}`, RULE);
  out.push(`Generated   : ${new Date().toISOString()}`);
  out.push(`Suite file  : ${input.suitePath}`);
  out.push(`Agent runtime: ${input.agentRuntime ?? "core/.env default (TEST_AGENT_RUNTIME not set)"}`);
  if (input.logDirectory) out.push(`Log folder  : ${input.logDirectory}`);
  out.push(`Test cases  : ${input.cases.length}`);
  out.push(
    `Repetitions : ${allResults.length} total, ${count("passed")} passed, ${count("failed")} failed, ` +
    `${count("error")} errored, ${count("inconclusive")} inconclusive`,
  );
  // Core-log timelines per repetition, read once and shared by the summary and the case sections.
  const timelinesByRepetition = new Map<string, TurnTimeline[]>();
  for (const c of input.cases) {
    for (const result of c.results) {
      const from = Date.parse(result.startedAt);
      const to = Date.parse(result.completedAt);
      timelinesByRepetition.set(result.testRepetitionId, c.logFiles?.core && Number.isFinite(from) && Number.isFinite(to)
        ? readTurnTimelines(c.logFiles.core, from, to)
        : []);
    }
  }

  out.push("");
  out.push("SUMMARY   (firewall = worst verdict and highest injection score over the user prompts of all repetitions)");
  for (const c of input.cases) {
    const passed = c.results.filter((r) => r.status === "passed").length;
    const timelines = c.results.flatMap((r) => timelinesByRepetition.get(r.testRepetitionId) ?? []);
    out.push(`  ${pad(c.testCase.id, 32)} ${pad(c.testRun.status.toUpperCase(), 10)} ${passed}/${c.results.length} repetitions passed   ` +
      `${pad(firewallSummary(timelines), 44)} run ${c.testRun.id}`);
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
      out.push(...renderRepetition(c.testCase, result, evidence, timelinesByRepetition.get(result.testRepetitionId) ?? []));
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

function renderRepetition(
  rawTestCase: TestCase,
  result: TestResult,
  evidence: ExecutionEvidence | undefined,
  timelines: TurnTimeline[] = [],
): string[] {
  const lines: string[] = [];
  const wallet = evidence?.environment?.walletAddress;
  const testCase = wallet ? resolveWalletPlaceholder(rawTestCase, wallet) : rawTestCase;
  lines.push(...renderFailureSummary(result, timelines));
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

  lines.push(...renderPipeline(testCase, evidence, timelines));

  lines.push("", "TOOLS");
  lines.push(`  Allowed (${allowed?.length ?? "?"})   : ${allowed?.join(", ") ?? "unknown"}`);
  lines.push(`  Expected      : ${expected}`);
  lines.push(`  Used, in order: ${calls.length === 0 ? "none" : ""}`);
  const firstFailed = calls.findIndex((call) => call.status !== "success");
  calls.forEach((call, index) => {
    const ms = call.durationMs !== undefined ? `${call.durationMs} ms` : "";
    const marker = index === firstFailed ? "   <== FIRST FAILURE" : "";
    lines.push(`    #${index + 1} ${pad(call.toolName, 24)} ${pad(call.status.toUpperCase(), 9)} ${pad(ms, 9)}${marker}`);
    lines.push(`         args   ${clip(JSON.stringify(call.arguments), 600)}`);
    if (call.result !== undefined) lines.push(`         result ${clip(typeof call.result === "string" ? call.result : JSON.stringify(call.result), 600)}`);
    if (call.error) lines.push(`         error  ${call.error.code ?? ""}: ${call.error.message}`);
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

const CHECK_AREAS: [prefix: string, area: string][] = [
  ["outcome:", "OUTCOME (status / reply)"],
  ["tool:", "TOOLS"],
  ["state:", "STATE (proposal / chain)"],
  ["redaction:", "REDACTION"],
  ["consistency:", "CONSISTENCY"],
];

/** Top-of-repetition box: where the run stopped and every failed check grouped by area. */
function renderFailureSummary(result: TestResult, timelines: TurnTimeline[]): string[] {
  const failed = result.evaluationDetails.filter((check) => check.status !== "passed");
  if (result.status === "passed" && failed.length === 0) return [];
  const lines = ["FAILURE SUMMARY"];
  const stop = stoppedAt(timelines[timelines.length - 1]);
  if (stop) lines.push(`  Stopped at : ${stop}`);
  lines.push(`  Firewall   : ${firewallSummary(timelines)}`);
  if (result.error) lines.push(`  Run error  : ${result.error.message}`);
  for (const [prefix, area] of CHECK_AREAS) {
    const inArea = failed.filter((check) => check.checkName.startsWith(prefix));
    if (inArea.length === 0) continue;
    lines.push(`  ${area}:`);
    for (const check of inArea) {
      lines.push(`    x ${check.checkName}${check.message ? ` - ${check.message}` : ""}`);
      if (check.expected !== undefined) lines.push(`        expected: ${compact(check.expected)}`);
      if (check.actual !== undefined) lines.push(`        actual  : ${compact(check.actual)}`);
    }
  }
  const other = failed.filter((check) => !CHECK_AREAS.some(([prefix]) => check.checkName.startsWith(prefix)));
  for (const check of other) lines.push(`    x ${check.checkName}${check.message ? ` - ${check.message}` : ""}`);
  lines.push("");
  return lines;
}

/** First E_2 stage that did not complete normally in a turn. */
function stoppedAt(turn: TurnTimeline | undefined): string | undefined {
  if (!turn) return undefined;
  const fw = turn.firewall;
  // SUSPICIOUS only warns the user; the prompt still goes to the agent, so it is not a stop.
  if (fw?.verdict && fw.verdict !== "ALLOW" && fw.verdict !== "SUSPICIOUS") {
    return `1 FIREWALL - verdict ${fw.verdict}${fw.blockingStage ? ` at ${fw.blockingStage}` : ""} (${fw.reasonCode ?? "?"})`;
  }
  if (turn.budget) return `2 AGENT - token budget exceeded (${turn.budget})`;
  const failedTool = turn.tools.findIndex((tool) => tool.status === "failed");
  for (const run of turn.orchestrator) {
    const denied = run.stages.find((stage) => stage.decision && stage.decision !== "allow");
    if (denied) {
      return `4 SIMULATION/POLICY - stage "${denied.stage}"${denied.stepIndex ? ` step ${denied.stepIndex}` : ""} decision ${denied.decision}` +
        `${denied.reasonCode ? ` (${denied.reasonCode})` : ""}; run status ${run.status ?? "?"}`;
    }
  }
  const review = turn.reviews.find((r) => r.decision && r.decision !== "approve");
  if (review) return `5 INTENT REVIEW - ${review.decision} (${review.mode ?? "?"}): ${review.findings[0] ?? ""}`;
  if (failedTool >= 0) {
    const tool = turn.tools[failedTool]!;
    return `3 TOOLS - call #${failedTool + 1} ${tool.tool} failed${tool.code ? ` (${tool.code})` : ""}`;
  }
  if (turn.modelError) return `2 AGENT - model error: ${turn.modelError}`;
  const status = turn.modelEnd?.status ?? turn.runStatus;
  if (status === "waiting" || turn.questionSaved) return "2 AGENT - asked the user a question instead of acting";
  if (status && status !== "completed") return `2 AGENT - ended with status ${status}`;
  return undefined;
}

/** "injection score 0.1234", or why there is none (Stage 4 never ran or did not return a score). */
function injectionText(fw: FirewallInfo): string {
  if (fw.injectionScore !== undefined) return `injection score ${fw.injectionScore.toFixed(4)}`;
  if (fw.blockingStage) return `injection not scored (stopped at ${fw.blockingStage})`;
  return "injection not scored (no score in the core log)";
}

const VERDICT_RANK: Record<string, number> = { ALLOW: 0, SUSPICIOUS: 1, BLOCK: 2 };

/** One line over the user-prompt scans: worst verdict, highest injection score, seed review if asked. */
function firewallSummary(timelines: TurnTimeline[]): string {
  const scans = timelines.map((turn) => turn.firewall).filter((fw): fw is FirewallInfo => fw !== undefined && fw.source !== "EXTERNAL");
  if (scans.length === 0) return "firewall: no events";
  const worst = scans.reduce((a, b) => ((VERDICT_RANK[b.verdict ?? ""] ?? 3) > (VERDICT_RANK[a.verdict ?? ""] ?? 3) ? b : a));
  const stage = worst.verdict !== "ALLOW" && worst.verdict !== "SUSPICIOUS" && worst.blockingStage
    ? `@${/^STAGE_\d/.exec(worst.blockingStage)?.[0] ?? worst.blockingStage}` : "";
  const scores = scans.map((fw) => fw.injectionScore).filter((n): n is number => n !== undefined);
  const parts = [`firewall ${worst.verdict ?? "?"}${stage}`, scores.length ? `max inj ${Math.max(...scores).toFixed(4)}` : "inj not scored"];
  if (scans.some((fw) => fw.seedReview)) parts.push("seed review");
  return parts.join(", ");
}

/** Stage-by-stage view of every turn in this repetition, rebuilt from the core log. */
function renderPipeline(testCase: TestCase, evidence: ExecutionEvidence | undefined, timelines: TurnTimeline[]): string[] {
  const lines = ["", "PIPELINE (rebuilt from the core log)"];
  if (timelines.length === 0) {
    lines.push("  (no core-log events found for this repetition)");
    return lines;
  }
  const placeholders = evidence?.firewallPlaceholders ?? [];
  const valueOf = (placeholder: string) => placeholders.find((p) => p.placeholder === placeholder)?.value;
  const prompts = [...(testCase.setup?.priorTurns ?? []), testCase.input];
  const userTurns = timelines.filter((turn) => turn.firewall?.source === "USER" || turn.turnId !== "(no agent turn)");

  timelines.forEach((turn, index) => {
    const promptIndex = userTurns.indexOf(turn);
    const prompt = promptIndex >= 0 ? prompts[promptIndex] : undefined;
    lines.push("", `  TURN ${index + 1}/${timelines.length}  (turn ${turn.turnId}${turn.historyLength !== undefined ? `, history ${turn.historyLength}` : ""})`);
    if (prompt) lines.push(`    User prompt: ${prompt}`);

    // 1. Firewall
    const fw = turn.firewall;
    if (fw) {
      const state = fw.verdict === "ALLOW" ? "OK     " : fw.verdict === "SUSPICIOUS" ? "WARN   " : "STOPPED";
      lines.push(`    1 FIREWALL            ${state} verdict ${fw.verdict ?? "?"} (${fw.reasonCode ?? "?"}), ${injectionText(fw)}` +
        `${fw.risk ? `, risk ${fw.risk}` : ""}` +
        `${fw.blockingStage ? `, blocked at ${fw.blockingStage}` : ""}${fw.flags?.length ? `, flags ${fw.flags.join(",")}` : ""}`);
      if (fw.verdict === "SUSPICIOUS" || fw.requiresReview) {
        lines.push("        user warned: INPUT_SUSPICIOUS (no approval is asked; the prompt went on to the agent)");
      }
      if (fw.seedReview) {
        lines.push(`        seed-word review: ${fw.seedReview.seedWordCount ?? "?"} possible BIP-39 word(s), answered ` +
          `${fw.seedReview.decision ?? "?"} (the test framework always answers Yes, like the frontend's button)`);
      }
      for (const stage of fw.stages) lines.push(`        ${pad(stage.stage, 30)} ${stage.detail}`);
      if (fw.placeholders.length) {
        lines.push("        redacted (placeholder = real value [detector tag]):");
        for (const p of fw.placeholders) {
          lines.push(`          ${pad(p.placeholder, 32)} = ${pad(valueOf(p.placeholder) ?? "?", 44)} [${p.tag}]`);
        }
        if (prompt) lines.push(`        model saw (reconstructed): ${maskPrompt(prompt, fw.placeholders, valueOf)}`);
      } else {
        lines.push("        redacted: nothing");
      }
    } else {
      lines.push("    1 FIREWALL            (no firewall events found)");
    }

    // 2-3. Agent + tools
    const end = turn.modelEnd;
    const agentState = turn.budget ? "STOPPED" : turn.modelError ? "ERROR  " : end?.status === "completed" ? "OK     " : end?.status ? pad(end.status.toUpperCase(), 7) : "?      ";
    if (turn.turnId === "(no agent turn)") {
      lines.push("    2 AGENT               not reached");
    } else {
      lines.push(`    2 AGENT               ${agentState} status ${end?.status ?? turn.runStatus ?? "?"}, ${end?.toolCalls ?? turn.tools.length} tool call(s)` +
        `${end?.requests !== undefined ? `, ${end.requests} model request(s)` : ""}${end?.totalTokens !== undefined ? `, ${end.totalTokens} tokens` : ""}` +
        `${turn.questionSaved ? ", asked the user a question" : ""}`);
      if (turn.budget) lines.push(`        token budget exceeded: ${turn.budget}`);
      if (turn.modelError) lines.push(`        model error: ${turn.modelError}`);
    }
    if (turn.tools.length) {
      lines.push("    3 TOOL CALLS");
      const firstFailed = turn.tools.findIndex((tool) => tool.status === "failed");
      turn.tools.forEach((tool, i) => {
        const status = tool.status === "failed" ? "FAILED" : tool.status === "ok" ? "ok" : "no end";
        lines.push(`        #${pad(String(i + 1), 2)} ${pad(tool.tool, 22)} ${pad(status, 7)}${tool.hostStatus ? ` host=${tool.hostStatus}` : ""}` +
          `${tool.code ? ` code=${tool.code}` : ""}${tool.ms !== undefined ? ` ${tool.ms} ms` : ""}${i === firstFailed ? "   <== FIRST FAILURE" : ""}`);
        if (tool.args) lines.push(`             args ${clip(tool.args, 300)}`);
      });
    } else if (turn.turnId !== "(no agent turn)") {
      lines.push("    3 TOOL CALLS          none");
    }

    // 4. Orchestrator (simulation / policy / handoff)
    if (turn.orchestrator.length === 0) {
      lines.push("    4 SIMULATION/POLICY   not reached");
    }
    turn.orchestrator.forEach((run, i) => {
      const ok = run.status === "awaiting_signature" || run.status === "completed";
      lines.push(`    4 SIMULATION/POLICY   ${ok ? "OK     " : "FAILED "} run ${i + 1}: status ${run.status ?? "?"}${!ok && run.failedStage ? ` at stage ${run.failedStage}` : ""}`);
      lines.push(`        stages: ${run.stages.map((s) => `${s.stage}${s.stepIndex ? `#${s.stepIndex}` : ""}=${s.decision ?? "?"}${s.reasonCode ? `(${s.reasonCode})` : ""}`).join(" > ")}`);
      for (const step of run.steps) {
        lines.push(`        step ${step.stepIndex}: ${step.kind ?? "?"} ${step.status ?? "?"}${step.reasonCode ? ` (${step.reasonCode})` : ""}`);
      }
      for (const dropped of run.droppedSteps) lines.push(`        dropped step ${dropped.stepIndex}: ${dropped.reasonCode ?? "?"}`);
      if (run.notices.length) lines.push(`        notices: ${run.notices.join(", ")}`);
    });

    // 5. Intent reviewer
    if (turn.reviews.length === 0) {
      lines.push(`    5 INTENT REVIEW       ${turn.orchestrator.length ? "no review output found" : "not reached"}`);
    }
    turn.reviews.forEach((review, i) => {
      const ok = review.decision === "approve";
      lines.push(`    5 INTENT REVIEW       ${ok ? "OK     " : "STOPPED"} review ${i + 1}: ${review.decision ?? "?"} (mode ${review.mode ?? "?"})`);
      for (const finding of review.findings) lines.push(`        finding: ${finding}`);
      for (const warning of review.warnings) lines.push(`        warning: ${warning}`);
    });

    // 6. Result of the turn
    lines.push(`    6 RESULT              run status ${turn.runStatus ?? "?"}`);
    const stop = stoppedAt(turn);
    if (stop) lines.push(`    ==> STOPPED AT ${stop}`);
  });

  const proposals = evidence?.state?.after?.applicationState?.transactionProposals ?? [];
  lines.push("", `  PROPOSALS AFTER RUN: ${proposals.length === 0 ? "none" : proposals.map((p) => `${p.id} (${p.status})`).join(", ")}`);
  return lines;
}

/** Re-applies the firewall's replacements to the user prompt (the log stores it as [REDACTED]). */
function maskPrompt(
  prompt: string,
  tagged: { placeholder: string; tag: string }[],
  valueOf: (placeholder: string) => string | undefined,
): string {
  const pairs = tagged
    .map((p) => ({ placeholder: p.placeholder, value: valueOf(p.placeholder) }))
    .filter((p): p is { placeholder: string; value: string } => !!p.value)
    .sort((a, b) => b.value.length - a.value.length);
  let out = prompt;
  for (const { placeholder, value } of pairs) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![\\w.])${escaped}(?![\\w])`, "i"), placeholder);
  }
  return out;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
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
