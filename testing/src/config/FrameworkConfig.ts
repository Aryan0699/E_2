export interface FrameworkConfig {
  maxWorkers: number;
  repetitions: number;
  executionTimeoutMs: number;
  anvilStartupTimeoutMs: number;
  anvilShutdownTimeoutMs: number;
  appStartupTimeoutMs: number;
  anvilPort: number;
  appPort: number;
  dataRootDirectory: string;
  anvilPortBindRetries: number;
}