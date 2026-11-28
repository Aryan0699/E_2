export type TestRunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface TestRun {
  id: string;
  testCaseId: string;
  status: TestRunStatus;
  totalRepetitions: number;
  config: TestRunConfig;
  startedAt?: string;
  completedAt?: string;
}

export interface TestRunConfig {
  repetitions: number;
  maxWorkers: number;
  resetStateBeforeEachRepetition: boolean;
  freshAgentContext: boolean;
}