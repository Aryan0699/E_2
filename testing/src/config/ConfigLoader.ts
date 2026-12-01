import process from "node:process";
import { readFile } from "node:fs/promises";

export type ConfigSource = "file" | "environment" | "default";
export type EnvironmentValueParser = (
  value: string
) => unknown;

export interface LoadedConfig {
  values: Record<string, unknown>;
  source: ConfigSource;
}

export class ConfigLoader {
  constructor(
    private readonly configFilePath: string
  ) {}

  async loadFromFile(): Promise<LoadedConfig> {
    try {
      const fileContent = await readFile(
        this.configFilePath,
        "utf-8"
      );

      const parsedConfig: unknown = JSON.parse(fileContent);

      if (
        typeof parsedConfig !== "object" ||
        parsedConfig === null ||
        Array.isArray(parsedConfig)
      ) {
        throw new Error(
          "Configuration file must contain a valid JSON object."
        );
      }

      return {
        values: parsedConfig as Record<string, unknown>,
        source: "file",
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      throw new Error(
        `Failed to load configuration from "${this.configFilePath}": ${message}`,
        { cause: error }
      );
    }
  }

    loadFromEnvironment(
    environmentKeys: Record<string, string>,
    parsers: Record<string, EnvironmentValueParser> = {}
  ): LoadedConfig {
    const values: Record<string, unknown> = {};

    for (const [configKey, environmentKey] of Object.entries(
      environmentKeys
    )) {
      const environmentValue = process.env[environmentKey];

      if (environmentValue === undefined) {
        continue;
      }

      const parser = parsers[configKey];

      try {
        values[configKey] = parser
          ? parser(environmentValue)
          : environmentValue;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);

        throw new Error(
          `Failed to parse environment variable "${environmentKey}" for configuration key "${configKey}": ${message}`,
          { cause: error }
        );
      }
    }

    return {
      values,
      source: "environment",
    };
  }

  loadDefaults(
    defaultValues: Record<string, unknown>
  ): LoadedConfig {
    return {
      values: { ...defaultValues },
      source: "default",
    };
  }
    mergeConfigurations(
    ...configs: LoadedConfig[]
  ): Record<string, unknown> {
    const mergedValues: Record<string, unknown> = {};

    for (const config of configs) {
      Object.assign(mergedValues, config.values);
    }

    return mergedValues;
  }
    async loadMergedConfiguration(
    defaultValues: Record<string, unknown>,
    environmentKeys: Record<string, string>,
    parsers: Record<string, EnvironmentValueParser> = {}
  ): Promise<Record<string, unknown>> {
    const defaultConfig = this.loadDefaults(defaultValues);

    const fileConfig = await this.loadFromFile();

    const environmentConfig = this.loadFromEnvironment(
      environmentKeys,
      parsers
    );

    return this.mergeConfigurations(
      defaultConfig,
      fileConfig,
      environmentConfig
    );
  }
}