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
  /**
   * Which E_2 chat runtime to test. Unset = whatever core/.env's CHAT_AGENT_MODULE selects.
   * "minimal" = single agent + reviewer; "planned" = planner + builder + reviewer.
   */
  agentRuntime?: AgentRuntime;
}

export const AGENT_RUNTIMES = ["minimal", "planned"] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];