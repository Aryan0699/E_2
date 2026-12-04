
export type InstanceStatus =
  | "initializing"
  | "ready"
  | "busy"
  | "stopping"
  | "stopped"
  | "failed";

export interface InstanceContext {
  id: string;
  workerId: string;
  status: InstanceStatus;
  createdAt: string;

  application: {
    processId?: number;
    host: string;
    port: number;
    baseUrl: string;
    databasePath: string;
    vaultDatabasePath: string;
  };

  anvil: {
    processId?: number;
    host: string;
    port: number;
    rpcUrl: string;
    chainId: number;
  };

  mcp: {
    processId?: number;
    transport: "stdio";
    status: "starting" | "connected" | "disconnected" | "failed";
    allowedTools?: string[];
    agentModel?: string;
  };

  resources: {
    workingDirectory: string;
    dataDirectory: string;
    logDirectory: string;
  };

  startedAt?: string;
  stoppedAt?: string;
  lastHealthCheckAt?: string;
}
