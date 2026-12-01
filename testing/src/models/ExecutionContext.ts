import type { RedactionExpectationPlan } from "../redaction/SensitiveDataRegistry.js";

export interface ExecutionContext {
  testRunId: string;
  testCaseId: string;
  repetitionId: string;
  repetitionNumber: number;
  workerId: string;
  userId: string;
  walletAddress: string;
  walletChainId: number;
  startedAt: string;
  instanceId: string;
  applicationInstanceId: string;
  anvilInstanceId: string;
  llm: {
  provider: string;
  model: string;
};
  /** From TestCase.expectedRedactions; fingerprints only, never the plaintext values. */
  redactionPlan: RedactionExpectationPlan[];
  timeoutMs?: number;
  deadlineAt?: string;
  metadata?: Record<string, unknown>;
  
}