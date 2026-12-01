export type TestRepetitionStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface TestRepetition {
  id: string;
  testRunId: string;
  testCaseId: string;
  repetitionNumber: number;
  workerId?: string;
  resultId?: string;
  status: TestRepetitionStatus;
  startedAt?: string;
  completedAt?: string;
}