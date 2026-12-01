
import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestRun } from "../models/Testrun.js";
import type {
  AgentSession,
  AgentSessionRequest,
} from "../llm/AgentAdapter.js";

export interface ContextIsolatorOptions {
  /** Creates a NEW application chat (AgentAdapter.createSession), so it starts with no history. */
  createChatSession: (request: AgentSessionRequest) => Promise<AgentSession>;
}

export interface ContextIsolationInput {
  testRun: TestRun;
  repetition: TestRepetition;
  executionContext: ExecutionContext;
}

interface ManagedChatSession {
  session: AgentSession;
  testRunId: string;
  testCaseId: string;
  workerId: string;
  userId: string;
  repetitionId: string;
}

export class ContextIsolator {
  private readonly createChatSession: ContextIsolatorOptions["createChatSession"];

  private readonly sessions = new Map<string, ManagedChatSession>();

  constructor(options: ContextIsolatorOptions) {
    if (!options || typeof options !== "object") {
      throw new Error("Context isolator options are required.");
    }

    if (typeof options.createChatSession !== "function") {
      throw new Error("A chat session factory is required.");
    }

    this.createChatSession = options.createChatSession;
  }

  async resolveChatSession(input: ContextIsolationInput): Promise<AgentSession> {
    this.validateInput(input);

    const {
      testRun,
      repetition,
      executionContext,
    } = input;

    const requiresFreshSession =
      testRun.config.resetStateBeforeEachRepetition ||
      testRun.config.freshAgentContext;

    const sessionKey = this.createSessionKey({
      testRunId: testRun.id,
      testCaseId: testRun.testCaseId,
      workerId: executionContext.workerId,
      userId: executionContext.userId,
      ...(requiresFreshSession && {
        repetitionId: repetition.id,
      }),
    });

    const existingSession = this.sessions.get(sessionKey);

    if (existingSession) {
      return existingSession.session;
    }

    const session = await this.createChatSession({
      testRunId: testRun.id,
      testCaseId: testRun.testCaseId,
      repetitionId: repetition.id,
      workerId: executionContext.workerId,
      executionId: repetition.id,
    });

    if (typeof session?.sessionId !== "string" || !session.sessionId.trim()) {
      await session?.close();
      throw new Error(
        "Chat session factory returned an invalid session ID.",
      );
    }

    this.sessions.set(sessionKey, {
      session,
      testRunId: testRun.id,
      testCaseId: testRun.testCaseId,
      workerId: executionContext.workerId,
      userId: executionContext.userId,
      repetitionId: repetition.id,
    });

    return session;
  }

  /** Closes the chat(s) opened for one repetition. */
  releaseRepetition(repetitionId: string): Promise<number> {
    if (typeof repetitionId !== "string" || !repetitionId.trim()) {
      throw new Error("A valid repetition ID is required.");
    }

    return this.release((session) => session.repetitionId === repetitionId);
  }

  releaseTestRun(testRunId: string): Promise<number> {
    if (typeof testRunId !== "string" || !testRunId.trim()) {
      throw new Error("A valid test run ID is required.");
    }

    return this.release((session) => session.testRunId === testRunId);
  }

  releaseWorker(workerId: string): Promise<number> {
    if (typeof workerId !== "string" || !workerId.trim()) {
      throw new Error("A valid worker ID is required.");
    }

    return this.release((session) => session.workerId === workerId);
  }

  clear(): Promise<number> {
    return this.release(() => true);
  }

  private async release(
    matches: (session: ManagedChatSession) => boolean,
  ): Promise<number> {
    const released: ManagedChatSession[] = [];

    for (const [key, session] of this.sessions) {
      if (matches(session)) {
        this.sessions.delete(key);
        released.push(session);
      }
    }

    // Close every matched session even if one close fails.
    await Promise.allSettled(released.map((entry) => entry.session.close()));

    return released.length;
  }

  hasSession(input: ContextIsolationInput): boolean {
    this.validateInput(input);

    const {
      testRun,
      repetition,
      executionContext,
    } = input;

    const requiresFreshSession =
      testRun.config.resetStateBeforeEachRepetition ||
      testRun.config.freshAgentContext;

    const sessionKey = this.createSessionKey({
      testRunId: testRun.id,
      testCaseId: testRun.testCaseId,
      workerId: executionContext.workerId,
      userId: executionContext.userId,
      ...(requiresFreshSession && {
        repetitionId: repetition.id,
      }),
    });

    return this.sessions.has(sessionKey);
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  private validateInput(input: ContextIsolationInput): void {
    if (!input || typeof input !== "object") {
      throw new Error(
        "Context isolation input must be provided.",
      );
    }

    const {
      testRun,
      repetition,
      executionContext,
    } = input;

    if (!testRun || !repetition || !executionContext) {
      throw new Error(
        "Test run, repetition and execution context are required.",
      );
    }

    if (!testRun.id?.trim() || !testRun.testCaseId?.trim()) {
      throw new Error("Valid test run and test case IDs are required.");
    }

    if (
      typeof testRun.config?.freshAgentContext !== "boolean" ||
      typeof testRun.config?.resetStateBeforeEachRepetition !== "boolean"
    ) {
      throw new Error(
        "Test run must define valid context and state-reset settings.",
      );
    }

    if (!repetition.id?.trim()) {
      throw new Error("Repetition ID is required.");
    }

    if (
      repetition.testRunId !== testRun.id ||
      repetition.testCaseId !== testRun.testCaseId
    ) {
      throw new Error(
        "Repetition does not belong to the provided test run and test case.",
      );
    }

    if (
      executionContext.testRunId !== testRun.id ||
      executionContext.testCaseId !== testRun.testCaseId ||
      executionContext.repetitionId !== repetition.id
    ) {
      throw new Error(
        "Execution context does not match the provided test run, test case and repetition.",
      );
    }

    if (!executionContext.workerId?.trim()) {
      throw new Error("Execution context worker ID is required.");
    }

    if (
      repetition.workerId &&
      repetition.workerId !== executionContext.workerId
    ) {
      throw new Error(
        "Repetition is assigned to a different worker.",
      );
    }

    if (!executionContext.userId?.trim()) {
      throw new Error("Execution context user ID is required.");
    }
  }

  private createSessionKey(input: {
    testRunId: string;
    testCaseId: string;
    workerId: string;
    userId: string;
    repetitionId?: string;
  }): string {
    return JSON.stringify([
      input.testRunId,
      input.testCaseId,
      input.workerId,
      input.userId,
      input.repetitionId ?? null,
    ]);
  }
}
