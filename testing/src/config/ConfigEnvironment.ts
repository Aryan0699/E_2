import type { EnvironmentValueParser } from "./ConfigLoader.js";

/*
 * Framework configuration environment variables.
 */

export const frameworkEnvironmentKeys: Record<string, string> = {
  maxWorkers: "TEST_MAX_WORKERS",
  repetitions: "TEST_REPETITIONS",
  executionTimeoutMs: "TEST_EXECUTION_TIMEOUT_MS",
  anvilStartupTimeoutMs: "TEST_ANVIL_STARTUP_TIMEOUT_MS",
  appStartupTimeoutMs: "TEST_APP_STARTUP_TIMEOUT_MS",
  anvilPort: "TEST_ANVIL_PORT",
  appPort: "TEST_APP_PORT",
  dataRootDirectory: "TEST_DATA_ROOT_DIRECTORY",
  instancesDirectory: "TEST_INSTANCES_DIRECTORY",
  anvilShutdownTimeoutMs: "ANVIL_SHUTDOWN_TIMEOUT_MS",
  anvilPortBindRetries: "ANVIL_PORT_BIND_RETRIES",
};

export const frameworkEnvironmentParsers: Record<
  string,
  EnvironmentValueParser
> = {
  maxWorkers: (value) => Number(value),
  repetitions: (value) => Number(value),
  executionTimeoutMs: (value) => Number(value),
  anvilStartupTimeoutMs: (value) => Number(value),
  anvilShutdownTimeoutMs: (value) => Number(value),
  appStartupTimeoutMs: (value) => Number(value),
  anvilPort: (value) => Number(value),
  appPort: (value) => Number(value),
  anvilPortBindRetries: (value) => Number(value),
  
};

/*
 * Test environment configuration environment variables.
 */

export const environmentEnvironmentKeys: Record<string, string> = {
  name: "TEST_ENVIRONMENT_NAME",
  chainId: "TEST_CHAIN_ID",
  anvilHost: "TEST_ANVIL_HOST",
  initialBalanceEth: "TEST_INITIAL_BALANCE_ETH",
  anvilExecutablePath: "TEST_ANVIL_EXECUTABLE_PATH",
  anvilForkUrl: "TEST_ANVIL_FORK_URL",
  anvilForkBlockNumber: "TEST_ANVIL_FORK_BLOCK_NUMBER",
  anvilResetStrategy: "TEST_ANVIL_RESET_STRATEGY",
  appWorkingDirectory: "TEST_APP_WORKING_DIRECTORY",
  appStartCommand: "TEST_APP_START_COMMAND",
  appStartArgs: "TEST_APP_START_ARGS",
  appEnvironmentVariables: "TEST_APP_ENVIRONMENT_VARIABLES",
  agentRuntime: "TEST_AGENT_RUNTIME",
};

export const environmentEnvironmentParsers: Record<
  string,
  EnvironmentValueParser
> = {
  chainId: (value) => Number(value),
  anvilForkBlockNumber: (value) => Number(value),

  // These two variables must contain valid JSON.
  // Example: ["run", "http"]
  appStartArgs: (value) => JSON.parse(value),

  // Example: {"NODE_ENV":"test","HTTP_HOST":"127.0.0.1"}
  appEnvironmentVariables: (value) => JSON.parse(value),
};