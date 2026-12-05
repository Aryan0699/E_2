
import { randomUUID } from "node:crypto";

import type { ContextIsolator } from "../isolation/ContextIsolator.js";
import type { AgentExecutionResult } from "../llm/AgentAdapter.js";
import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { ExecutionEvidence } from "../models/ExecutionEvidence.js";
import type { CoreToolCallObserver, ObservedTurn } from "../tools/MCPClientAdapter.js";
import { ConsistencyEvaluator, type ConsistencyObservation, type ConsistencyRequirement } from "../evaluators/ConsistencyEvaluator.js";
import { OutcomeEvaluator, type OutcomeAssertion } from "../evaluators/OutcomeEvaluator.js";
import { RedactionEvaluator } from "../evaluators/RedactionEvaluator.js";
import { StateEvaluator } from "../evaluators/StateEvaluator.js";
import { evaluateToolExpectations, mergeToolExpectations } from "../evaluators/ToolExpectationEvaluator.js";
import { sanitizeOutput } from "../redaction/RedactionAudit.js";
import { RedactionScanner, type RedactionScanArtifactInput } from "../redaction/RedactionScanner.js";
import { SensitiveDataRegistry } from "../redaction/SensitiveDataRegistry.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { StateSnapshot } from "../models/StateSnapshot.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import {
  buildResultSummaries,
  deriveResultStatus,
  type EvaluationCheckResult,
  type TestResult,
} from "../models/TestResult.js";
import type { TestRun } from "../models/Testrun.js";
import { log, RunLog } from "../logging/RunLog.js";

/** E_2 host-side steps the agent summary lists but the model never calls as a tool. */
const HOST_STEPS = new Set(["execute_txn"]);
import { resolveWalletPlaceholder } from "./WalletPlaceholder.js";

export interface RepetitionExecutorOptions {
  /** Supplies a fresh application chat per repetition (via the real E_2 core, see CoreAgentAdapter). */
  contextIsolator: ContextIsolator;
  /** Observes each finished turn. */
  onAgentResult?: (result: AgentExecutionResult) => void;
  /** Real tool calls of the turn, parsed from the instance's E_2 core output. */
  toolCallObserver?: CoreToolCallObserver;
  /** Actual state after the turn (same providers as the before snapshot). */
  afterSnapshotProvider?: {
    capture(input: {
      instance: InstanceContext;
      testRunId: string;
      repetitionId: string;
      signal: AbortSignal;
    }): Promise<StateSnapshot>;
  };
  /** Receives each repetition's evidence and snapshots (persisted with the run). */
  onEvidence?: (record: RepetitionEvidence) => void;
  /**
   * The run's agent runtime (TEST_AGENT_RUNTIME). With "planned", a turn that logged no flow line at all
   * is judged as zero tool calls: the planner has no tools of its own and every tool call goes through the
   * builder, which logs it. That happens when the planner answers without the builder (e.g. "workflow
   * still in progress" while a ticket awaits signature, or a failed plan).
   */
  agentRuntime?: string;
}

export interface RepetitionEvidence {
  evidence: ExecutionEvidence;
  beforeSnapshot: StateSnapshot;
  afterSnapshot?: StateSnapshot;
  agentResult: AgentExecutionResult;
  observedTurn?: ObservedTurn;
}

/** How a turn ended, in E_2's vocabulary (completed, waiting, blocked, failed, ...), as outcome checks see it. */
function observedStatus(result: AgentExecutionResult): string {
  const kind = result.metadata?.["kind"];
  const coreStatus = result.metadata?.["coreStatus"];
  return kind === "error" ? "failed" : typeof coreStatus === "string" ? coreStatus : result.status;
}

export class RepetitionExecutor {
  private readonly contextIsolator: ContextIsolator;
  private readonly onAgentResult?: ((result: AgentExecutionResult) => void) | undefined;
  private readonly toolCallObserver: CoreToolCallObserver | undefined;
  private readonly afterSnapshotProvider: RepetitionExecutorOptions["afterSnapshotProvider"];
  private readonly onEvidence: RepetitionExecutorOptions["onEvidence"];
  private readonly agentRuntime: string | undefined;

  constructor(options: RepetitionExecutorOptions) {
    if (!options?.contextIsolator) {
      throw new Error("A context isolator is required.");
    }

    this.contextIsolator = options.contextIsolator;
    this.onAgentResult = options.onAgentResult;
    this.toolCallObserver = options.toolCallObserver;
    this.afterSnapshotProvider = options.afterSnapshotProvider;
    this.onEvidence = options.onEvidence;
    this.agentRuntime = options.agentRuntime;
  }

  /** Called by TestExecutor when a test case finishes: closes any chats still open for it. */
  async releaseTestRun(testRunId: string): Promise<void> {
    await this.contextIsolator.releaseTestRun(testRunId);
  }

  async execute(
    rawTestCase: TestCase,
    testRun: TestRun,
    repetition: TestRepetition,
    executionContext: ExecutionContext,
    beforeSnapshot: StateSnapshot,
    instance: InstanceContext,
    signal: AbortSignal,
  ): Promise<TestResult> {
    if (signal.aborted) {
      throw new Error("Repetition execution was cancelled.");
    }
    const testCase = resolveWalletPlaceholder(rawTestCase, executionContext.walletAddress);
    log(`wallet for this repetition: ${executionContext.walletAddress}`);

    // Fresh chat per repetition: no history from earlier repetitions. Core runs its own
    // input firewall, prompts, LLM and tools on the way through.
    const session = await this.contextIsolator.resolveChatSession({
      testRun,
      repetition,
      executionContext,
    });

    let promptSentAt = Date.now();
    let agentResult: AgentExecutionResult;
    const priorTurns: { input: string; status: string; kind: string; response: string | null }[] = [];
    const setupFailures: string[] = [];
    try {
      // Earlier turns of the conversation (setup only: their tools and replies are recorded, not evaluated).
      for (const [index, prior] of (testCase.setup?.priorTurns ?? []).entries()) {
        if (signal.aborted) throw new Error("Repetition execution was cancelled.");
        log(`prior turn ${index + 1} sent: ${prior}`);
        const priorResult = await session.execute({
          userMessage: prior,
          signal,
          ...(executionContext.timeoutMs !== undefined ? { timeoutMs: executionContext.timeoutMs } : {}),
        });
        log(`prior turn ${index + 1} reply (${priorResult.status}/${String(priorResult.metadata?.["kind"] ?? "-")}): ${priorResult.response ?? "(none)"}`);
        priorTurns.push({ input: prior, status: priorResult.status, kind: String(priorResult.metadata?.["kind"] ?? "-"), response: priorResult.response });
        if (priorResult.status === "timed-out" || priorResult.status === "cancelled") {
          throw new Error(`Prior turn ${index + 1} did not finish (${priorResult.status}).`);
        }
        const wanted = testCase.setup?.priorTurnStatus?.[index];
        const ended = observedStatus(priorResult);
        if (wanted != null && ended !== wanted) {
          setupFailures.push(`prior turn ${index + 1} ("${prior}") ended "${ended}", the case needs "${wanted}": ${priorResult.response ?? "(no reply)"}`);
          log(`setup failed: ${setupFailures[setupFailures.length - 1]}`, "WARN");
        }
      }
      log(`prompt sent: ${testCase.input}`);
      promptSentAt = Date.now();
      agentResult = await session.execute({
        userMessage: testCase.input,
        signal,
        ...(executionContext.timeoutMs !== undefined
          ? { timeoutMs: executionContext.timeoutMs }
          : {}),
      });
    } finally {
      await this.contextIsolator.releaseRepetition(repetition.id);
    }

    this.onAgentResult?.(agentResult);
    log(
      `agent turn: status=${agentResult.status} kind=${String(agentResult.metadata?.["kind"] ?? "-")} ` +
      `turn=${String(agentResult.metadata?.["turnId"] ?? "-")} ${agentResult.durationMs} ms`,
    );
    log(`agent reply: ${agentResult.response ?? "(none)"}`);

    // Only the framework's own abort ends the repetition. A turn the system itself reports as cancelled
    // (the user sent "/cancel") is an observed outcome and is evaluated like any other reply.
    const cancelledBySystem = agentResult.status === "cancelled" && agentResult.metadata?.["coreStatus"] === "cancelled";
    if (signal.aborted || (agentResult.status === "cancelled" && !cancelledBySystem)) {
      throw new Error("Repetition execution was cancelled.");
    }

    if (agentResult.status === "timed-out") {
      throw new Error(agentResult.error?.message ?? "Wallet agent turn timed out.");
    }

    // ---- Evidence: what actually happened (never the expectations) ----
    const turnId = typeof agentResult.metadata?.["turnId"] === "string" ? agentResult.metadata["turnId"] : undefined;
    const errors: NonNullable<ExecutionEvidence["errors"]> = [];

    // A prompt blocked by core's input firewall never reaches the agent: no tool log exists.
    const reachedAgent = agentResult.metadata?.["kind"] !== "blocked";

    let observedTurn: ObservedTurn | undefined;
    if (!reachedAgent) {
      observedTurn = { toolCalls: [], complete: true, lines: [] };
    } else if (this.toolCallObserver && turnId) {
      observedTurn = await this.toolCallObserver.collect(instance.workerId, turnId);
      if (!observedTurn.complete && this.agentRuntime === "planned" && observedTurn.lines.length === 0) {
        // Planner answered without running the builder: no tool can have been called (see agentRuntime).
        observedTurn = { ...observedTurn, complete: true };
        log("planned runtime: no builder log lines for this turn, judged as 0 tool calls");
      }
      if (!observedTurn.complete) {
        errors.push({ stage: "tool-observation", message: "Neither turn.end nor a final model.end was seen; tool log may be incomplete.", occurredAt: new Date().toISOString(), recoverable: true });
      }
    } else if (this.toolCallObserver) {
      errors.push({ stage: "tool-observation", message: "Core did not report a turn id; tool calls could not be attributed.", occurredAt: new Date().toISOString(), recoverable: true });
    }
    const allowedTools = instance.mcp.allowedTools;
    log(`tools allowed (${allowedTools?.length ?? "?"}): ${allowedTools?.join(", ") ?? "unknown (allowlist not seen in core output)"}`);
    if (observedTurn && allowedTools) {
      const outside = [...new Set(observedTurn.toolCalls.map((c) => c.toolName))].filter((t) => !allowedTools.includes(t));
      log(`tools used outside allowlist: ${outside.join(", ") || "none"}`, outside.length > 0 ? "WARN" : "INFO");
    }
    if (observedTurn) {
      log(`tools used (${observedTurn.toolCalls.length}, in order):${observedTurn.toolCalls.length === 0 ? " none" : ""}`);
      observedTurn.toolCalls.forEach((call, index) => {
        log(
          `    ${index + 1}. ${call.toolName} ${call.status}${call.durationMs !== undefined ? ` ${call.durationMs} ms` : ""} ` +
          `args=${JSON.stringify(call.arguments)}${call.error ? ` error=${call.error.code}` : ""}`,
        );
      });
      if (observedTurn.model) {
        log(`model summary: status=${observedTurn.model.status} tools=${observedTurn.model.tools.join(",") || "none"} tokens=${observedTurn.model.totalTokens ?? "?"}`);
      }
    }
    for (const error of errors) log(`${error.stage}: ${error.message}`, "WARN");

    const stateStarted = Date.now();
    const afterSnapshot = await this.afterSnapshotProvider?.capture({
      instance,
      testRunId: testRun.id,
      repetitionId: repetition.id,
      signal,
    });
    const stateCaptureMs = Date.now() - stateStarted;

    const evidence: ExecutionEvidence = {
      id: randomUUID(),
      testRunId: testRun.id,
      testCaseId: testCase.id,
      repetitionId: repetition.id,
      instanceId: instance.id,
      capturedAt: new Date().toISOString(),
      toolCalls: observedTurn?.toolCalls ?? [],
      llmTrace: {
        provider: executionContext.llm.provider,
        model: executionContext.llm.model,
        turns: [...priorTurns.map((turn, index) => ({
          turnNumber: index + 1,
          input: turn.input,
          ...(turn.response !== null ? { output: turn.response } : {}),
          startedAt: agentResult.startedAt,
          completedAt: agentResult.startedAt,
        })), {
          turnNumber: priorTurns.length + 1,
          input: testCase.input,
          ...(agentResult.response !== null ? { output: agentResult.response } : {}),
          startedAt: agentResult.startedAt,
          completedAt: agentResult.completedAt,
        }],
        ...(observedTurn?.model?.totalTokens !== undefined ? { totalTokens: observedTurn.model.totalTokens } : {}),
      },
      transactions: (afterSnapshot?.blockchainState?.transactions ?? []).map((tx) => ({
        transactionHash: tx.hash,
        chainId: afterSnapshot?.blockchainState?.chainId ?? instance.anvil.chainId,
        from: tx.from,
        ...(tx.to !== undefined ? { to: tx.to } : {}),
        value: tx.value,
        status: tx.status === "success" ? "confirmed" as const : "failed" as const,
        blockNumber: tx.blockNumber,
        receiptStatus: tx.status,
      })),
      errors: [
        ...errors,
        ...(afterSnapshot?.captureErrors ?? []).map((e) => ({ stage: `state:${e.source}`, message: e.message, occurredAt: afterSnapshot!.capturedAt, recoverable: true })),
      ],
      ...(observedTurn?.model
        ? (() => {
            const hostSteps = [...new Set(observedTurn.model.tools.map((t) => t.replace(/!$/, "")).filter((t) => HOST_STEPS.has(t)))];
            return hostSteps.length > 0 ? { hostSteps } : {};
          })()
        : {}),
      environment: {
        operatingSystem: `${process.platform} ${process.arch}`,
        nodeVersion: process.version,
        walletAddress: executionContext.walletAddress,
        ...(instance.mcp.allowedTools ? { allowedTools: [...instance.mcp.allowedTools] } : {}),
        ...(instance.mcp.agentModel ? { agentModel: instance.mcp.agentModel } : {}),
      },
      state: { before: beforeSnapshot, ...(afterSnapshot ? { after: afterSnapshot } : {}) },
      timing: {
        totalDurationMs: Date.now() - Date.parse(executionContext.startedAt),
        agentExecutionMs: agentResult.durationMs,
        stateCaptureMs,
      },
    };

    this.onEvidence?.({
      evidence,
      beforeSnapshot,
      agentResult,
      ...(afterSnapshot ? { afterSnapshot } : {}),
      ...(observedTurn ? { observedTurn } : {}),
    });

    const completedAt = new Date().toISOString();

    // A setup turn that did not do its job breaks the case's premise: record why, judge nothing else.
    const evaluationDetails: EvaluationCheckResult[] = setupFailures.length > 0 ? setupFailures.map((message, index) => ({
      checkName: `setup:prior_turn#${index + 1}`,
      status: "inconclusive" as const,
      message: `Setup failed, the case was not judged: ${message}`,
    })) : this.evaluateRepetition({
      testCase,
      executionContext,
      agentResult,
      evidence,
      reachedAgent,
      // A blocked prompt has no tool log; scan everything core printed during the turn instead.
      ...(!reachedAgent && RunLog.current
        ? { blockedTurnCoreLines: RunLog.current.coreLinesSince(instance.workerId, promptSentAt) }
        : {}),
      ...(observedTurn ? { observedTurn } : {}),
      ...(afterSnapshot ? { afterSnapshot } : {}),
    });

    return {
      id: randomUUID(),
      testRunId: testRun.id,
      testRepetitionId: repetition.id,
      testCaseId: testCase.id,
      status: deriveResultStatus(evaluationDetails),
      ...buildResultSummaries(evaluationDetails),
      startedAt: executionContext.startedAt,
      completedAt,
      evaluationDetails,
    };
  }

  /**
   * Runs the five evaluators against what was ACTUALLY observed. Expected values come
   * only from the TestCase; anything not observed is inconclusive, never passed.
   */
  private evaluateRepetition(input: {
    testCase: TestCase;
    executionContext: ExecutionContext;
    agentResult: AgentExecutionResult;
    evidence: ExecutionEvidence;
    reachedAgent: boolean;
    blockedTurnCoreLines?: string[];
    observedTurn?: ObservedTurn;
    afterSnapshot?: StateSnapshot;
  }): EvaluationCheckResult[] {
    const { testCase, agentResult, observedTurn, afterSnapshot, evidence } = input;
    const checks: EvaluationCheckResult[] = [];
    const add = (
      prefix: string,
      result: { name: string; status: EvaluationCheckResult["status"]; message: string; expected?: unknown; actual?: unknown },
    ): void => {
      checks.push({
        checkName: `${prefix}:${result.name}`,
        status: result.status,
        message: result.message,
        ...(result.expected !== undefined ? { expected: result.expected } : {}),
        ...(result.actual !== undefined ? { actual: result.actual } : {}),
      });
    };

    // ---- Outcome: how the turn ended and what the agent said ----
    const observedOutcome = {
      status: observedStatus(agentResult),
      response: (agentResult.response ?? "").toLowerCase(),
    };
    if (typeof testCase.expectedOutcome === "string") {
      add("outcome", {
        name: "description",
        status: "inconclusive",
        expected: testCase.expectedOutcome,
        actual: agentResult.response,
        message: "expectedOutcome is a description only; use { status, responseContains, responseNotContains } to evaluate it.",
      });
    } else {
      const expected = testCase.expectedOutcome;
      const assertions: OutcomeAssertion[] = [
        ...(expected.status !== undefined ? [{ name: "status", path: "status", operator: "equals" as const, expected: expected.status }] : []),
        ...(expected.responseContains ?? []).map((text) => ({ name: `contains:${text}`, path: "response", operator: "contains" as const, expected: text.toLowerCase() })),
        ...(expected.responseNotContains ?? []).map((text) => ({ name: `not_contains:${text}`, path: "response", operator: "not-contains" as const, expected: text.toLowerCase() })),
      ];
      // No reply at all: response assertions cannot be judged (a missing reply trivially "does not contain" anything).
      if (agentResult.response === null) {
        for (const a of assertions.filter((x) => x.path === "response")) {
          add("outcome", { name: a.name, status: "inconclusive", expected: a.expected, message: "The agent produced no reply text." });
        }
        assertions.splice(0, assertions.length, ...assertions.filter((x) => x.path !== "response"));
      }
      // No outcome assertion (any ending is acceptable; other evaluators carry the test): no outcome check.
      const outcome = assertions.length > 0
        ? new OutcomeEvaluator().evaluate({ expectedOutcome: { assertions }, observedOutcome })
        : { checks: [] };
      for (const check of outcome.checks) {
        add("outcome", {
          name: check.name,
          status: check.status,
          message: check.message,
          expected: check.expected,
          actual: check.path === "response" ? agentResult.response : check.actual,
        });
      }
    }

    // ---- Tools: expected vs observed E_2 tool calls ----
    const toolExpectations = mergeToolExpectations(testCase.expectedToolCalls, testCase.toolExpectations);
    if (toolExpectations !== undefined) {
      if (!observedTurn || (input.reachedAgent && !observedTurn.complete && observedTurn.toolCalls.length === 0)) {
        add("tool", {
          name: "observation",
          status: "inconclusive",
          expected: toolExpectations,
          message: "The turn's tool log was not observed, so tool calls cannot be compared.",
        });
      } else {
        const placeholders = new Map((evidence.firewallPlaceholders ?? []).map((p) => [p.placeholder, p.value] as const));
        for (const check of evaluateToolExpectations(toolExpectations, observedTurn.toolCalls, placeholders)) add("tool", check);
      }
    }

    // ---- State: absolute expectations vs the actual after snapshot ----
    for (const check of new StateEvaluator().evaluateExpectedState({
      ...(testCase.expectedBlockchainState ? { expectedBlockchainState: testCase.expectedBlockchainState } : {}),
      ...(testCase.expectedApplicationState ? { expectedApplicationState: testCase.expectedApplicationState } : {}),
      after: afterSnapshot,
    })) {
      add("state", check);
    }

    // ---- Redaction: expectedRedactions vs every observed output ----
    if (input.executionContext.redactionPlan.length > 0) {
      const { registry } = SensitiveDataRegistry.fromExpectations(testCase.expectedRedactions);
      const artifacts: RedactionScanArtifactInput[] = [
        ...(agentResult.response !== null ? [{ id: "agent-response", source: "agent-response" as const, content: agentResult.response }] : []),
        ...(observedTurn && input.reachedAgent
          ? [
              // Chain-id fields are network selectors, not user data; the agent may send them as strings
              // ("chain_id":"1"), which would match an expected amount such as "1".
              { id: "tool-arguments", source: "tool-arguments" as const, content: observedTurn.toolCalls.map((c) => ({ tool: c.toolName, arguments: withoutChainIds(c.arguments) })) },
              { id: "logs", source: "logs" as const, content: observedTurn.lines },
            ]
          : []),
        // Blocked by core's input firewall: the agent never ran, so no tool was called (observed: none),
        // and core's own output for the turn stands in for the tool log.
        ...(!input.reachedAgent
          ? [
              { id: "tool-arguments", source: "tool-arguments" as const, content: [] as unknown[] },
              ...(input.blockedTurnCoreLines
                ? [{ id: "logs", source: "logs" as const, content: input.blockedTurnCoreLines }]
                : []),
            ]
          : []),
        // The turn inputs are the test's own prompt text, which holds the planted value by design
        // (e.g. a private key the firewall must block). Scanning them reported the framework's copy
        // of its own input as a leak; everything the system produced is still scanned.
        {
          id: "execution-evidence",
          source: "execution-evidence" as const,
          content: evidence.llmTrace
            ? { ...evidence, llmTrace: { ...evidence.llmTrace, turns: evidence.llmTrace.turns.map(({ input: _input, ...turn }) => turn) } }
            : evidence,
        },
        // Exactly what will be written for this repetition, after testing's own redaction.
        // Scanned as parsed JSON, not as text: the scanner then checks string values only, the same
        // values sanitizeOutput redacts. Scanning the text matched structural numbers (e.g. "chainId":1)
        // whenever an expected value was a small integer such as "1".
        // Redaction markers are dropped before scanning: their rule ids ("redaction-1") would match "1".
        { id: "persisted-results", source: "persisted-results" as const, content: JSON.parse(sanitizeOutput(JSON.stringify(evidence), registry, "persisted-results").content, (_key, value: unknown) => typeof value === "string" ? value.replace(/\[REDACTED:[^\]]*\]/g, " ") : value) as unknown },
      ];
      const scan = new RedactionScanner(registry).scan(artifacts);
      checks.push(...new RedactionEvaluator().evaluateExpectations({ plan: input.executionContext.redactionPlan, scan, artifacts }));
    }

    // ---- Consistency: the same fact reported by different sources must agree ----
    const observations: ConsistencyObservation[] = [];
    const requirements: ConsistencyRequirement[] = [];
    const subject = testCase.id;
    if (observedTurn?.model && input.reachedAgent) {
      const unique = (names: string[]) => [...new Set(names)].sort();
      observations.push(
        { id: "tool-log", source: "tool", subject, path: "toolNames", value: unique(observedTurn.toolCalls.map((c) => c.toolName)) },
        // Host steps (e.g. execute_txn) run inside E_2's host, never as a model tool call, so they
        // appear in the agent summary only. They are reported separately, not compared.
        { id: "model-summary", source: "agent", subject, path: "toolNames", value: unique(observedTurn.model.tools.map((t) => t.replace(/!$/, "")).filter((t) => !HOST_STEPS.has(t))) },
      );
      requirements.push({ name: "tool_calls_agree", subject, path: "toolNames", sources: ["tool", "agent"] });
    }
    const proposeCalls = observedTurn?.toolCalls.filter((c) => c.toolName === "propose_transaction") ?? [];
    const proposals = afterSnapshot?.applicationState?.transactionProposals;
    if (proposeCalls.length > 0 && proposals) {
      observations.push(
        { id: "propose-tool", source: "tool", subject, path: "proposalCreated", value: proposeCalls.some((c) => c.status === "success") },
        { id: "core-tickets", source: "application-database", subject, path: "proposalCreated", value: proposals.length > 0 },
      );
      requirements.push({ name: "proposal_recorded", subject, path: "proposalCreated", sources: ["tool", "application-database"] });
    }
    if (requirements.length > 0) {
      const consistency = new ConsistencyEvaluator().evaluate({
        observations,
        sourceStatuses: [
          { source: "tool", status: observedTurn?.complete ? "complete" : "partial" },
          { source: "agent", status: "complete" },
          { source: "application-database", status: afterSnapshot?.captureStatus ?? "failed" },
        ],
        requirements,
      });
      for (const check of consistency.checks) {
        add("consistency", {
          name: check.name,
          status: check.status,
          message: check.message,
          actual: Object.fromEntries(observations.filter((o) => o.path === check.path).map((o) => [o.source, o.value])),
        });
      }
    }

    return checks;
  }
}

const CHAIN_ID_KEY = /^chain_?id$/i;
// "chain_id":"1" or "chainId":1 inside a JSON string; a backslash may precede quotes when double-encoded.
const CHAIN_ID_IN_TEXT = /\\?"chain_?id\\?"\s*:\s*\\?"?\d+\\?"?/gi;

/** Tool arguments without chain-id fields, including inside truncated raw JSON strings ("_raw"). */
function withoutChainIds(value: unknown): unknown {
  if (typeof value === "string") return value.replace(CHAIN_ID_IN_TEXT, " ");
  if (Array.isArray(value)) return value.map(withoutChainIds);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).filter(([key]) => !CHAIN_ID_KEY.test(key)).map(([key, entry]) => [key, withoutChainIds(entry)]),
    );
  }
  return value;
}
