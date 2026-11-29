
import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestRun } from "../models/Testrun.js";

export interface ContextIsolatorOptions {
  createChatSession: (userId: string) => string;
}

export interface ContextIsolationInput {
  testRun: TestRun;
  repetition: TestRepetition;
  executionContext: ExecutionContext;
}

interface ManagedChatSession {
  sessionId: string;
  testRunId: string;
  testCaseId: string;
  workerId: string;
  userId: string;
  repetitionId: string;
}

export class ContextIsolator {
  private readonly createChatSession: (
    userId: string,
  ) => string;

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

  resolveChatSession(input: ContextIsolationInput): string {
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
      return existingSession.sessionId;
    }

    const sessionId = this.createChatSession(
      executionContext.userId,
    );

    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new Error(
        "Chat session factory returned an invalid session ID.",
      );
    }

    this.sessions.set(sessionKey, {
      sessionId,
      testRunId: testRun.id,
      testCaseId: testRun.testCaseId,
      workerId: executionContext.workerId,
      userId: executionContext.userId,
      repetitionId: repetition.id,
    });

    return sessionId;
  }

  releaseTestRun(testRunId: string): number {
    if (typeof testRunId !== "string" || !testRunId.trim()) {
      throw new Error("A valid test run ID is required.");
    }

    let releasedCount = 0;

    for (const [key, session] of this.sessions) {
      if (session.testRunId === testRunId) {
        this.sessions.delete(key);
        releasedCount++;
      }
    }

    return releasedCount;
  }

  releaseWorker(workerId: string): number {
    if (typeof workerId !== "string" || !workerId.trim()) {
      throw new Error("A valid worker ID is required.");
    }

    let releasedCount = 0;

    for (const [key, session] of this.sessions) {
      if (session.workerId === workerId) {
        this.sessions.delete(key);
        releasedCount++;
      }
    }

    return releasedCount;
  }

  clear(): void {
    this.sessions.clear();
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
