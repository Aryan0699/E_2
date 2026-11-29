
import { randomUUID } from "node:crypto";

import type {
  ChatAgentRuntime,
  ChatEvent,
  ChatHost,
  ChatTurn,
} from "../../../core/src/chat/agent-runtime.js";

import type {
  FirewallInput,
  FirewallResult,
} from "../../../core/src/firewall/types.js";

import { InputFirewall } from "../../../core/src/firewall/firewall.service.js";

import type { ContextIsolator } from "../isolation/ContextIsolator.js";
import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { StateSnapshot } from "../models/StateSnapshot.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestResult } from "../models/TestResult.js";
import type { TestRun } from "../models/Testrun.js";

export interface RepetitionExecutorOptions {
  runtime: ChatAgentRuntime;
  firewall: InputFirewall;
  contextIsolator: ContextIsolator;

  createChatHost: (input: {
    userId: string;
    chatSessionId: string;
    turnId: string;
    walletAddress: string;
    walletChainId: number;
    firewall: Pick<FirewallResult, "verdict" | "traceId">;
  }) => ChatHost;

  onAgentEvent?: (event: ChatEvent) => void;
}

export class RepetitionExecutor {
  private readonly runtime: ChatAgentRuntime;
  private readonly firewall: InputFirewall;
  private readonly contextIsolator: ContextIsolator;
  private readonly createChatHost: RepetitionExecutorOptions["createChatHost"];
  private readonly onAgentEvent?: ((event: ChatEvent) => void) | undefined;

  constructor(options: RepetitionExecutorOptions) {
    this.runtime = options.runtime;
    this.firewall = options.firewall;
    this.contextIsolator = options.contextIsolator;
    this.createChatHost = options.createChatHost;
    this.onAgentEvent = options.onAgentEvent;
  }

  async execute(
    testCase: TestCase,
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

    const chatSessionId = this.contextIsolator.resolveChatSession({
      testRun,
      repetition,
      executionContext,
    });

    const firewallInput: FirewallInput = {
      userId: executionContext.userId,
      sessionId: chatSessionId,
      walletAddress: executionContext.walletAddress,
      prompt: testCase.input,
      promptId: repetition.id,
    };

    const firewallResult = await this.firewall.run(firewallInput);

    if (signal.aborted) {
      throw new Error("Repetition execution was cancelled.");
    }

    if (
      firewallResult.blocked ||
      firewallResult.verdict === "BLOCK" ||
      firewallResult.sanitizedPrompt === null
    ) {
      throw new Error("Prompt was blocked by the input firewall.");
    }

    const chatHost = this.createChatHost({
      userId: executionContext.userId,
      chatSessionId,
      turnId: repetition.id,
      walletAddress: executionContext.walletAddress,
      walletChainId: executionContext.walletChainId,
      firewall: {
        verdict: firewallResult.verdict,
        traceId: firewallResult.traceId,
      },
    });

    const turn: ChatTurn = await this.runtime.handle(
      firewallResult.sanitizedPrompt,
      chatHost,
      {
        signal,
        onEvent: (event) => {
          this.onAgentEvent?.(event);
        },
      },
    );

    if (turn.status === "cancelled" || signal.aborted) {
      throw new Error("Repetition execution was cancelled.");
    }

    if (turn.status !== "completed") {
      throw new Error(
        `Wallet agent execution ended with status: ${turn.status}`,
      );
    }

    const completedAt = new Date().toISOString();

    return {
      id: randomUUID(),
      testRunId: testRun.id,
      testRepetitionId: repetition.id,
      testCaseId: testCase.id,
      status: "inconclusive",
      evaluationSummary: {
        totalChecks: 2,
        passedChecks: 1,
        failedChecks: 0,
        inconclusiveChecks: 1,
      },
      startedAt: executionContext.startedAt,
      completedAt,
      evaluationDetails: [
        {
          checkName: "agent_execution",
          status: "passed",
          actual: turn.status,
          message: "Wallet agent completed execution.",
        },
        {
          checkName: "expected_outcome",
          status: "inconclusive",
          expected: testCase.expectedOutcome,
          actual: turn.text,
          message: "Expected outcome evaluation has not been implemented yet.",
        },
      ],
    };
  }
}
