import { AGENT_RUNTIMES } from "./EnvironmentConfig.js";

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
}

export class ConfigValidator {
  validate(
    config: Record<string, unknown>
  ): ConfigValidationResult {
    const errors: string[] = [];

    if (
      typeof config !== "object" ||
      config === null ||
      Array.isArray(config)
    ) {
      return {
        valid: false,
        errors: ["Configuration must be a valid object."],
      };
    }

    // Validate maximum worker count.
    if (
      typeof config.maxWorkers !== "number" ||
      !Number.isInteger(config.maxWorkers) ||
      config.maxWorkers < 1 ||
      config.maxWorkers > 4
    ) {
      errors.push(
        "maxWorkers must be an integer between 1 and 4."
      );
    }

    // Validate repetition count.
    if (
      typeof config.repetitions !== "number" ||
      !Number.isInteger(config.repetitions) ||
      config.repetitions < 1
    ) {
      errors.push(
        "repetitions must be a positive integer."
      );
    }

    // Validate execution timeout.
    if (
      typeof config.executionTimeoutMs !== "number" ||
      !Number.isInteger(config.executionTimeoutMs) ||
      config.executionTimeoutMs < 1
    ) {
      errors.push(
        "executionTimeoutMs must be a positive integer."
      );
    }

    // Validate Anvil startup timeout.
    if (
      typeof config.anvilStartupTimeoutMs !== "number" ||
      !Number.isInteger(config.anvilStartupTimeoutMs) ||
      config.anvilStartupTimeoutMs < 1
    ) {
      errors.push(
        "anvilStartupTimeoutMs must be a positive integer."
      );
    }

    // Validate Anvil port-binding retry count.
    if (
      typeof config.anvilPortBindRetries !== "number" ||
      !Number.isInteger(config.anvilPortBindRetries) ||
      config.anvilPortBindRetries < 0
    ) {
      errors.push(
        "anvilPortBindRetries must be a non-negative integer."
      );
    }

    // Validate Anvil shutdown timeout.
    if (
      typeof config.anvilShutdownTimeoutMs !== "number" ||
      !Number.isInteger(config.anvilShutdownTimeoutMs) ||
      config.anvilShutdownTimeoutMs < 1
    ) {
      errors.push(
        "anvilShutdownTimeoutMs must be a positive integer."
      );
    }

    // Validate application startup timeout.
    if (
      typeof config.appStartupTimeoutMs !== "number" ||
      !Number.isInteger(config.appStartupTimeoutMs) ||
      config.appStartupTimeoutMs < 1
    ) {
      errors.push(
        "appStartupTimeoutMs must be a positive integer."
      );
    }

    // Validate preferred Anvil port.
    if (
      typeof config.anvilPort !== "number" ||
      !Number.isInteger(config.anvilPort) ||
      config.anvilPort < 1 ||
      config.anvilPort > 65535
    ) {
      errors.push(
        "anvilPort must be an integer between 1 and 65535."
      );
    }

    // Validate preferred application port.
    if (
      typeof config.appPort !== "number" ||
      !Number.isInteger(config.appPort) ||
      config.appPort < 1 ||
      config.appPort > 65535
    ) {
      errors.push(
        "appPort must be an integer between 1 and 65535."
      );
    }

    // Ensure preferred ports are different.
    if (
      typeof config.anvilPort === "number" &&
      typeof config.appPort === "number" &&
      config.anvilPort === config.appPort
    ) {
      errors.push(
        "anvilPort and appPort must use different port numbers."
      );
    }

    // Validate worker data root directory.
    if (
      typeof config.dataRootDirectory !== "string" ||
      config.dataRootDirectory.trim().length === 0
    ) {
      errors.push(
        "dataRootDirectory must be a non-empty string."
      );
    }

    if (
      config.instancesDirectory !== undefined &&
      (typeof config.instancesDirectory !== "string" ||
        config.instancesDirectory.trim().length === 0)
    ) {
      errors.push(
        "instancesDirectory must be a non-empty string when set."
      );
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  validateEnvironment(
    config: Record<string, unknown>
  ): ConfigValidationResult {
    const errors: string[] = [];

    if (
      typeof config !== "object" ||
      config === null ||
      Array.isArray(config)
    ) {
      return {
        valid: false,
        errors: [
          "Environment configuration must be a valid object.",
        ],
      };
    }

    // Validate environment name.
    if (
      typeof config.name !== "string" ||
      config.name.trim().length === 0
    ) {
      errors.push(
        "Environment name must be a non-empty string."
      );
    }

    // Validate blockchain chain ID.
    if (
      typeof config.chainId !== "number" ||
      !Number.isInteger(config.chainId) ||
      config.chainId < 1
    ) {
      errors.push(
        "chainId must be a positive integer."
      );
    }

    // Validate Anvil host.
    if (
      typeof config.anvilHost !== "string" ||
      config.anvilHost.trim().length === 0
    ) {
      errors.push(
        "anvilHost must be a non-empty string."
      );
    }

    // Validate initial Anvil account balance.
    if (
      typeof config.initialBalanceEth !== "string" ||
      !/^\d+(\.\d+)?$/.test(config.initialBalanceEth) ||
      !Number.isFinite(Number(config.initialBalanceEth)) ||
      Number(config.initialBalanceEth) <= 0
    ) {
      errors.push(
        "initialBalanceEth must be a positive numeric string."
      );
    }

    // Validate optional Anvil executable path.
    if (
      config.anvilExecutablePath !== undefined &&
      (
        typeof config.anvilExecutablePath !== "string" ||
        config.anvilExecutablePath.trim().length === 0
      )
    ) {
      errors.push(
        "anvilExecutablePath must be a non-empty string when provided."
      );
    }

    // Validate optional fork settings.
    const forkUrl = config.anvilForkUrl;
    if (
      forkUrl !== undefined &&
      (typeof forkUrl !== "string" || !/^(https?|wss?):\/\/\S+$/.test(forkUrl.trim()))
    ) {
      errors.push("anvilForkUrl must be an http(s) or ws(s) URL when provided.");
    }
    const forkBlock = config.anvilForkBlockNumber;
    if (
      forkBlock !== undefined &&
      (typeof forkBlock !== "number" || !Number.isSafeInteger(forkBlock) || forkBlock < 1)
    ) {
      errors.push("anvilForkBlockNumber must be a positive integer when provided.");
    }
    if (forkBlock !== undefined && forkUrl === undefined) {
      errors.push("anvilForkBlockNumber needs anvilForkUrl (TEST_ANVIL_FORK_URL).");
    }
    if (
      config.agentRuntime !== undefined &&
      !(AGENT_RUNTIMES as readonly unknown[]).includes(config.agentRuntime)
    ) {
      errors.push(`agentRuntime must be one of: ${AGENT_RUNTIMES.join(", ")} (TEST_AGENT_RUNTIME).`);
    }
    // A real chain ID without a fork gives an empty chain that the core worker
    // treats as that real chain (e.g. ENS via RPC_URL_1 would point at it and fail).
    if (config.chainId !== 31337 && forkUrl === undefined) {
      errors.push(
        `chainId ${String(config.chainId)} needs a fork: set TEST_ANVIL_FORK_URL, or use chainId 31337 for a plain local chain.`
      );
    }

    // Validate Anvil reset strategy.
    if (
      config.anvilResetStrategy !== "snapshot" &&
      config.anvilResetStrategy !== "restart"
    ) {
      errors.push(
        'anvilResetStrategy must be either "snapshot" or "restart".'
      );
    }

    // Validate application working directory.
    if (
      typeof config.appWorkingDirectory !== "string" ||
      config.appWorkingDirectory.trim().length === 0
    ) {
      errors.push(
        "appWorkingDirectory must be a non-empty string."
      );
    }

    // Validate application startup command.
    if (
      typeof config.appStartCommand !== "string" ||
      config.appStartCommand.trim().length === 0
    ) {
      errors.push(
        "appStartCommand must be a non-empty string."
      );
    }

    // Validate application startup arguments.
    if (
      !Array.isArray(config.appStartArgs) ||
      !config.appStartArgs.every(
        (argument) => typeof argument === "string"
      )
    ) {
      errors.push(
        "appStartArgs must be an array of strings."
      );
    }

    // Validate application environment variables.
    if (
      typeof config.appEnvironmentVariables !== "object" ||
      config.appEnvironmentVariables === null ||
      Array.isArray(config.appEnvironmentVariables) ||
      !Object.values(config.appEnvironmentVariables).every(
        (value) => typeof value === "string"
      )
    ) {
      errors.push(
        "appEnvironmentVariables must be an object containing string values."
      );
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  validateAll(
    frameworkConfig: Record<string, unknown>,
    environmentConfig: Record<string, unknown>
  ): ConfigValidationResult {
    const frameworkResult = this.validate(frameworkConfig);

    const environmentResult =
      this.validateEnvironment(environmentConfig);

    const errors = [
      ...frameworkResult.errors.map(
        (error) => `Framework configuration: ${error}`
      ),
      ...environmentResult.errors.map(
        (error) => `Environment configuration: ${error}`
      ),
    ];

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}
