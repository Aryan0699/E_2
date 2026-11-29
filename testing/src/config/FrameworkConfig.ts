export interface FrameworkConfig {
  maxWorkers: number;
  repetitions: number;
  executionTimeoutMs: number;
  anvilStartupTimeoutMs: number;
  anvilShutdownTimeoutMs: number;
  appStartupTimeoutMs: number;
  anvilPort: number;
  appPort: number;
  /** Results and reports (kept). */
  dataRootDirectory: string;
  /**
   * Per-instance workspaces (copied E_2 source, test databases, logs). Defaults to
   * <OS temp>/e2-testing/instances so cloud-synced folders such as OneDrive never
   * sync or lock them.
   */
  instancesDirectory?: string;
  anvilPortBindRetries: number;
}