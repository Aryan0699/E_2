export interface EnvironmentConfig {
  name: string;
  chainId: number;
  anvilHost: string;
  initialBalanceEth: string;
  anvilExecutablePath?: string;
  anvilResetStrategy: "snapshot" | "restart";
  appWorkingDirectory: string;
  appStartCommand: string;
  appStartArgs: string[];
  appEnvironmentVariables: Record<string, string>;
}