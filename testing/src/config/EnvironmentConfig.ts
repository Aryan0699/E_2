export interface EnvironmentConfig {
  name: string;
  chainId: number;
  anvilHost: string;
  initialBalanceEth: string;
  anvilExecutablePath?: string;
  /** RPC of the real chain Anvil forks (holds an API key: set via TEST_ANVIL_FORK_URL, not JSON). */
  anvilForkUrl?: string;
  /** Pin the fork to this block so every run starts from the same state. */
  anvilForkBlockNumber?: number;
  anvilResetStrategy: "snapshot" | "restart";
  appWorkingDirectory: string;
  appStartCommand: string;
  appStartArgs: string[];
  appEnvironmentVariables: Record<string, string>;
}