export interface FrameworkConfig {

  maxWorkers: number;
  repetitions: number;
  executionTimeoutMs: number;
  anvilStartupTimeoutMs: number;
  appStartupTimeoutMs: number;  
  anvilPort: number;
  appPort: number;
  dataRootDirectory: string;
}