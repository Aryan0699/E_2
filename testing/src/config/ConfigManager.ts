
import {
  ConfigLoader,
  type EnvironmentValueParser,
} from "./ConfigLoader.js";

import { ConfigValidator } from "./ConfigValidator.js";
import {
  environmentEnvironmentKeys,
  environmentEnvironmentParsers,
  frameworkEnvironmentKeys,
  frameworkEnvironmentParsers,
} from "./ConfigEnvironment.js";

import type { FrameworkConfig } from "./FrameworkConfig.js";
import type { EnvironmentConfig } from "./EnvironmentConfig.js";

export interface LoadedConfigurations {
  framework: FrameworkConfig;
  environment: EnvironmentConfig;
}

export interface ConfigManagerOptions {
  frameworkConfigPath?: string;
  environmentConfigPath?: string;

  frameworkEnvironmentKeys?: Record<string, string>;
  environmentEnvironmentKeys?: Record<string, string>;

  frameworkParsers?: Record<string, EnvironmentValueParser>;
  environmentParsers?: Record<string, EnvironmentValueParser>;
}

export class ConfigManager {
  private readonly validator: ConfigValidator;

  constructor(
    private readonly options: ConfigManagerOptions
  ) {
    this.validator = new ConfigValidator();
  }

  async load(): Promise<LoadedConfigurations> {
    // Create independent loaders for the two configuration files.
    const frameworkLoader = new ConfigLoader(
      this.options.frameworkConfigPath ??
        fileURLToPath(new URL("../../config/default.json", import.meta.url))
    );

    const environmentLoader = new ConfigLoader(
      this.options.environmentConfigPath ??
        fileURLToPath(
          new URL(
            "../../config/test-environment.example.json",
            import.meta.url
          )
        )
    );

    // Load framework configuration and apply environment overrides.
    const frameworkConfig =
      await frameworkLoader.loadMergedConfiguration(
        {},
        this.options.frameworkEnvironmentKeys ?? frameworkEnvironmentKeys,
        this.options.frameworkParsers ?? frameworkEnvironmentParsers
      );

    // Load environment configuration and apply its overrides.
    const environmentConfig =
      await environmentLoader.loadMergedConfiguration(
        {},
        this.options.environmentEnvironmentKeys ?? environmentEnvironmentKeys,
        this.options.environmentParsers ?? environmentEnvironmentParsers
      );

    // Validate both configurations together.
    const validation = this.validator.validateAll(
      frameworkConfig,
      environmentConfig
    );

    if (!validation.valid) {
      throw new Error(
        [
          "Configuration validation failed:",
          ...validation.errors.map(
            (error) => `- ${error}`
          ),
        ].join("\n")
      );
    }

    // Return typed configurations after successful validation.
    return {
      framework: frameworkConfig as unknown as FrameworkConfig,
      environment: environmentConfig as unknown as EnvironmentConfig,
    };
  }
}
import { fileURLToPath } from "node:url";

