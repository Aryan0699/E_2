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
  timeoutMs?: number;
  deadlineAt?: string;
  metadata?: Record<string, unknown>;
  
}