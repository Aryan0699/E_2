import type { ToolCallEvidence } from "../models/ExecutionEvidence.js";
import type {
  MCPToolDefinition,
  ToolRegistry,
  ToolServerRegistration
} from "./ToolRegistry.js";

export type MCPConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "disconnecting"
  | "failed";

export interface MCPServerConfig {
  id: string;
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  transportType: "stdio" | "http" | "custom";
  requestTimeoutMs?: number;
  initializationTimeoutMs?: number;
  metadata?: Record<string, unknown>;
}

export interface MCPToolCallRequest {
  name: string;
  arguments: Record<string, unknown>;
}

export interface MCPTextContent {
  type: "text";
  text: string;
}

export interface MCPImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface MCPEmbeddedResourceContent {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

export interface MCPResourceLinkContent {
  type: "resource_link";
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface MCPAudioContent {
  type: "audio";
  data: string;
  mimeType: string;
}

export interface MCPToolResult {
  content: Array<
    | MCPTextContent
    | MCPImageContent
    | MCPEmbeddedResourceContent
    | MCPResourceLinkContent
    | MCPAudioContent
    | {
        type: string;
        [key: string]: unknown;
      }
  >;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export interface MCPClientCapabilities {
  tools: boolean;
}

export interface MCPServerInfo {
  name: string;
  version: string;
}

export interface MCPInitializeResult {
  protocolVersion: string;
  serverInfo: MCPServerInfo;
  capabilities: MCPClientCapabilities;
}

export interface MCPToolListResult {
  tools: MCPToolDefinition[];
  nextCursor?: string;
}

export interface MCPToolCallResult {
  content: MCPToolResult["content"];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
  metadata?: Record<string, unknown>;
}

export interface MCPClientConnection {
  initialize(): Promise<MCPInitializeResult>;

  listTools(cursor?: string): Promise<MCPToolListResult>;

  callTool(
    request: MCPToolCallRequest
  ): Promise<MCPToolResult>;

  close(): Promise<void>;
}

export interface MCPClientFactory {
  create(
    config: MCPServerConfig
  ): Promise<MCPClientConnection>;
}

export interface MCPConnectionSnapshot {
  serverId: string;
  serverName: string;
  status: MCPConnectionStatus;
  connectedAt?: string;
  disconnectedAt?: string;
  lastError?: string;
  protocolVersion?: string;
  serverInfo?: MCPServerInfo;
  capabilities?: MCPClientCapabilities;
  discoveredToolCount: number;
}

export interface MCPClientAdapterOptions {
  clock?: () => Date;
  maxToolDiscoveryPages?: number;
}

interface ManagedMCPConnection {
  config: MCPServerConfig;
  client: MCPClientConnection;
  status: MCPConnectionStatus;
  connectedAt?: string;
  disconnectedAt?: string;
  lastError?: string;
  initializeResult: MCPInitializeResult;
  discoveredToolCount: number;
  operationQueue: Promise<void>;
}

export class MCPClientAdapter {
  private readonly connections = new Map<
    string,
    ManagedMCPConnection
  >();

  private readonly clock: () => Date;
  private readonly maxToolDiscoveryPages: number;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly clientFactory: MCPClientFactory,
    options: MCPClientAdapterOptions = {}
  ) {
    if (!registry) {
      throw new Error("MCP client adapter requires a tool registry.");
    }

    if (!clientFactory || typeof clientFactory.create !== "function") {
      throw new Error(
        "MCP client adapter requires a valid MCP client factory."
      );
    }

    this.clock = options.clock ?? (() => new Date());
    this.maxToolDiscoveryPages =
      options.maxToolDiscoveryPages ?? 100;

    if (
      !Number.isSafeInteger(this.maxToolDiscoveryPages) ||
      this.maxToolDiscoveryPages < 1
    ) {
      throw new Error(
        "Maximum tool discovery pages must be a positive safe integer."
      );
    }
  }

  async connect(config: MCPServerConfig): Promise<MCPConnectionSnapshot> {
    this.validateServerConfig(config);

    if (this.connections.has(config.id)) {
      const existing = this.connections.get(config.id)!;

      if (existing.status === "connected") {
        return this.createSnapshot(existing);
      }

      throw new Error(
        `MCP server "${config.id}" already has a managed connection in status "${existing.status}".`
      );
    }

    const connection: ManagedMCPConnection = {
      config: this.cloneServerConfig(config),
      client: null as unknown as MCPClientConnection,
      status: "connecting",
      initializeResult: {
        protocolVersion: "",
        serverInfo: {
          name: config.name,
          version: ""
        },
        capabilities: {
          tools: false
        }
      },
      discoveredToolCount: 0,
      operationQueue: Promise.resolve()
    };

    this.connections.set(config.id, connection);

    try {
      const client = await this.clientFactory.create(
        this.cloneServerConfig(config)
      );

      this.validateClient(client);
      connection.client = client;

      const initializeResult = await client.initialize();

      this.validateInitializeResult(initializeResult);

      if (!initializeResult.capabilities.tools) {
        throw new Error(
          `MCP server "${config.id}" does not advertise tool support.`
        );
      }

      connection.initializeResult = this.cloneInitializeResult(
        initializeResult
      );

      const tools = await this.discoverAllTools(client);

      const registration: ToolServerRegistration = {
        id: config.id,
        name: config.name
      };

      this.registry.registerServer(registration);
      this.registry.replaceServerTools(config.id, tools);

      connection.discoveredToolCount = tools.length;
      connection.status = "connected";
      connection.connectedAt = this.getTimestamp();

      return this.createSnapshot(connection);
    } catch (error) {
      connection.status = "failed";
      connection.lastError = this.getErrorMessage(error);

      if (connection.client) {
        try {
          await connection.client.close();
        } catch (closeError) {
          connection.lastError =
            `${connection.lastError}; cleanup failed: ${this.getErrorMessage(closeError)}`;
        }
      }

      this.connections.delete(config.id);

      throw new Error(
        `Failed to connect to MCP server "${config.id}": ${connection.lastError}`,
        { cause: error }
      );
    }
  }

  async refreshTools(serverId: string): Promise<number> {
    this.validateId(serverId, "Server ID");

    const connection = this.requireConnectedConnection(serverId);

    return this.enqueue(connection, async () => {
      const tools = await this.discoverAllTools(connection.client);

      this.registry.replaceServerTools(serverId, tools);

      connection.discoveredToolCount = tools.length;

      return tools.length;
    });
  }

  async callTool(
    serverId: string,
    request: MCPToolCallRequest
  ): Promise<MCPToolCallResult> {
    this.validateId(serverId, "Server ID");
    this.validateToolCallRequest(request);

    const connection = this.requireConnectedConnection(serverId);

    return this.enqueue(connection, async () => {
      const result = await connection.client.callTool({
        name: request.name,
        arguments: this.cloneJsonObject(request.arguments)
      });

      return this.normalizeToolResult(result);
    });
  }

  async disconnect(serverId: string): Promise<void> {
    this.validateId(serverId, "Server ID");

    const connection = this.connections.get(serverId);

    if (!connection) {
      return;
    }

    if (connection.status === "disconnecting") {
      return;
    }

    connection.status = "disconnecting";

    await this.enqueue(connection, async () => {
      try {
        await connection.client.close();
      } finally {
        this.registry.unregisterServer(serverId);
        connection.status = "disconnected";
        connection.disconnectedAt = this.getTimestamp();
        this.connections.delete(serverId);
      }
    });
  }

  async disconnectAll(): Promise<void> {
    const serverIds = [...this.connections.keys()];
    const failures: Array<{
      serverId: string;
      error: string;
    }> = [];

    for (const serverId of serverIds.reverse()) {
      try {
        await this.disconnect(serverId);
      } catch (error) {
        failures.push({
          serverId,
          error: this.getErrorMessage(error)
        });
      }
    }

    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(
          (failure) =>
            new Error(
              `MCP server "${failure.serverId}": ${failure.error}`
            )
        ),
        "One or more MCP servers failed to disconnect."
      );
    }
  }

  getConnection(
    serverId: string
  ): MCPConnectionSnapshot | undefined {
    const connection = this.connections.get(serverId);

    if (!connection) {
      return undefined;
    }

    return this.createSnapshot(connection);
  }

  listConnections(): MCPConnectionSnapshot[] {
    return [...this.connections.values()].map((connection) =>
      this.createSnapshot(connection)
    );
  }

  isConnected(serverId: string): boolean {
    return this.connections.get(serverId)?.status === "connected";
  }

  private async discoverAllTools(
    client: MCPClientConnection
  ): Promise<MCPToolDefinition[]> {
    const tools: MCPToolDefinition[] = [];
    const cursors = new Set<string>();

    let cursor: string | undefined;
    let pages = 0;

    do {
      pages += 1;

      if (pages > this.maxToolDiscoveryPages) {
        throw new Error(
          "MCP tool discovery exceeded the configured page limit."
        );
      }

      const result = await client.listTools(cursor);

      this.validateToolListResult(result);

      for (const tool of result.tools) {
        tools.push(this.cloneToolDefinition(tool));
      }

      cursor = result.nextCursor;

      if (cursor !== undefined) {
        if (
          typeof cursor !== "string" ||
          cursor.trim().length === 0
        ) {
          throw new Error(
            "MCP server returned an invalid pagination cursor."
          );
        }

        if (cursors.has(cursor)) {
          throw new Error(
            "MCP server returned a repeated pagination cursor."
          );
        }

        cursors.add(cursor);
      }
    } while (cursor !== undefined);

    const names = new Set<string>();

    for (const tool of tools) {
      if (names.has(tool.name)) {
        throw new Error(
          `MCP server returned duplicate tool name "${tool.name}".`
        );
      }

      names.add(tool.name);
    }

    return tools;
  }

  private validateServerConfig(
    config: MCPServerConfig
  ): void {
    if (!config || typeof config !== "object") {
      throw new Error("Invalid MCP server configuration.");
    }

    this.validateId(config.id, "Server ID");
    this.validateId(config.name, "Server name");

    if (
      !["stdio", "http", "custom"].includes(config.transportType)
    ) {
      throw new Error("Invalid MCP transport type.");
    }

    if (config.transportType === "stdio") {
      this.validateId(config.command ?? "", "MCP server command");
    }

    if (
      config.transportType === "http" &&
      !this.isValidHttpUrl(config.url)
    ) {
      throw new Error(
        "HTTP MCP transport requires a valid HTTP or HTTPS URL."
      );
    }

    if (config.args !== undefined) {
      if (
        !Array.isArray(config.args) ||
        config.args.some((arg) => typeof arg !== "string")
      ) {
        throw new Error("MCP server arguments must be strings.");
      }
    }

    if (config.env !== undefined) {
      if (
        !config.env ||
        typeof config.env !== "object" ||
        Array.isArray(config.env)
      ) {
        throw new Error("MCP server environment must be an object.");
      }

      for (const [key, value] of Object.entries(config.env)) {
        if (
          key.trim().length === 0 ||
          typeof value !== "string"
        ) {
          throw new Error(
            "MCP server environment contains an invalid entry."
          );
        }
      }
    }

    if (
      config.requestTimeoutMs !== undefined &&
      (!Number.isSafeInteger(config.requestTimeoutMs) ||
        config.requestTimeoutMs <= 0)
    ) {
      throw new Error(
        "MCP request timeout must be a positive safe integer."
      );
    }

    if (
      config.initializationTimeoutMs !== undefined &&
      (!Number.isSafeInteger(config.initializationTimeoutMs) ||
        config.initializationTimeoutMs <= 0)
    ) {
      throw new Error(
        "MCP initialization timeout must be a positive safe integer."
      );
    }

    if (config.cwd !== undefined && typeof config.cwd !== "string") {
      throw new Error("MCP working directory must be a string.");
    }

    if (config.metadata !== undefined) {
      this.cloneJsonObject(config.metadata);
    }
  }

  private validateClient(
    client: MCPClientConnection
  ): void {
    if (!client || typeof client !== "object") {
      throw new Error("MCP client factory returned an invalid client.");
    }

    for (const method of [
      "initialize",
      "listTools",
      "callTool",
      "close"
    ] as const) {
      if (typeof client[method] !== "function") {
        throw new Error(
          `MCP client is missing required method "${method}".`
        );
      }
    }
  }

  private validateInitializeResult(
    result: MCPInitializeResult
  ): void {
    if (!result || typeof result !== "object") {
      throw new Error("MCP server returned an invalid initialize result.");
    }

    this.validateId(result.protocolVersion, "MCP protocol version");
    this.validateId(result.serverInfo?.name, "MCP server information name");
    this.validateId(result.serverInfo?.version, "MCP server version");

    if (
      !result.capabilities ||
      typeof result.capabilities.tools !== "boolean"
    ) {
      throw new Error(
        "MCP server returned invalid capabilities."
      );
    }
  }

  private validateToolListResult(
    result: MCPToolListResult
  ): void {
    if (!result || typeof result !== "object") {
      throw new Error("MCP server returned an invalid tool list.");
    }

    if (!Array.isArray(result.tools)) {
      throw new Error(
        "MCP server tool list must contain a tools array."
      );
    }

    if (
      result.nextCursor !== undefined &&
      typeof result.nextCursor !== "string"
    ) {
      throw new Error(
        "MCP server returned an invalid pagination cursor."
      );
    }
  }

  private validateToolCallRequest(
    request: MCPToolCallRequest
  ): void {
    if (!request || typeof request !== "object") {
      throw new Error("Invalid MCP tool call request.");
    }

    this.validateId(request.name, "Tool name");

    if (
      !request.arguments ||
      typeof request.arguments !== "object" ||
      Array.isArray(request.arguments)
    ) {
      throw new Error("MCP tool arguments must be an object.");
    }

    this.cloneJsonObject(request.arguments);
  }

  private normalizeToolResult(
    result: MCPToolResult
  ): MCPToolCallResult {
    if (!result || typeof result !== "object") {
      throw new Error("MCP server returned an invalid tool result.");
    }

    if (!Array.isArray(result.content)) {
      throw new Error(
        "MCP tool result must contain a content array."
      );
    }

    if (
      result.isError !== undefined &&
      typeof result.isError !== "boolean"
    ) {
      throw new Error(
        "MCP tool result contains an invalid error flag."
      );
    }

    const content: MCPToolCallResult["content"] = result.content.map(
      (item) => {
        if (
          !item ||
          typeof item !== "object" ||
          Array.isArray(item)
        ) {
          throw new Error(
            "MCP tool result contains an invalid content item."
          );
        }

        return this.cloneJsonValue(
          item,
          new WeakSet<object>()
        ) as unknown as MCPToolCallResult["content"][number];
      }
    );

    return {
      content,
      isError: result.isError ?? false,
      ...(result.structuredContent !== undefined
        ? {
            structuredContent: this.cloneJsonObject(
              result.structuredContent
            )
          }
        : {}),
      ...(result.metadata !== undefined
        ? {
            metadata: this.cloneJsonObject(result.metadata)
          }
        : {})
    };
  }

  private cloneToolDefinition(
    tool: MCPToolDefinition
  ): MCPToolDefinition {
    if (!tool || typeof tool !== "object") {
      throw new Error("MCP server returned an invalid tool definition.");
    }

    this.validateId(tool.name, "Tool name");

    if (
      !tool.inputSchema ||
      typeof tool.inputSchema !== "object" ||
      Array.isArray(tool.inputSchema)
    ) {
      throw new Error(
        `Tool "${tool.name}" has an invalid input schema.`
      );
    }

    return {
      name: tool.name,
      inputSchema: this.cloneJsonObject(tool.inputSchema),
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      ...(tool.outputSchema !== undefined
        ? {
            outputSchema: this.cloneJsonObject(tool.outputSchema)
          }
        : {}),
      ...(tool.annotations !== undefined
        ? {
            annotations: this.cloneJsonObject(
              tool.annotations as unknown as Record<string, unknown>
            ) as unknown as NonNullable<
              MCPToolDefinition["annotations"]
            >
          }
        : {}),
      ...(tool.meta !== undefined
        ? { meta: this.cloneJsonObject(tool.meta) }
        : {})
    };
  }

  private cloneInitializeResult(
    result: MCPInitializeResult
  ): MCPInitializeResult {
    return {
      protocolVersion: result.protocolVersion,
      serverInfo: {
        name: result.serverInfo.name,
        version: result.serverInfo.version
      },
      capabilities: {
        tools: result.capabilities.tools
      }
    };
  }

  private cloneServerConfig(
    config: MCPServerConfig
  ): MCPServerConfig {
    return {
      ...config,
      ...(config.args !== undefined
        ? { args: [...config.args] }
        : {}),
      ...(config.env !== undefined
        ? { env: { ...config.env } }
        : {}),
      ...(config.metadata !== undefined
        ? { metadata: this.cloneJsonObject(config.metadata) }
        : {})
    };
  }

  private cloneJsonObject(
    value: Record<string, unknown>
  ): Record<string, unknown> {
    return this.cloneJsonValue(
      value,
      new WeakSet<object>()
    ) as Record<string, unknown>;
  }

  private cloneJsonValue(
    value: unknown,
    ancestors: WeakSet<object>
  ): unknown {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    ) {
      return value;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(
          "MCP data contains a non-finite number."
        );
      }

      return value;
    }

    if (typeof value !== "object") {
      throw new Error(
        "MCP data contains a non-JSON-compatible value."
      );
    }

    if (ancestors.has(value)) {
      throw new Error(
        "MCP data contains a circular reference."
      );
    }

    ancestors.add(value);

    try {
      if (Array.isArray(value)) {
        return value.map((item) =>
          this.cloneJsonValue(item, ancestors)
        );
      }

      const prototype = Object.getPrototypeOf(value);

      if (
        prototype !== Object.prototype &&
        prototype !== null
      ) {
        throw new Error(
          "MCP data must contain only plain objects."
        );
      }

      const result: Record<string, unknown> = {};

      for (const [key, item] of Object.entries(value)) {
        result[key] = this.cloneJsonValue(item, ancestors);
      }

      return result;
    } finally {
      ancestors.delete(value);
    }
  }

  private async enqueue<T>(
    connection: ManagedMCPConnection,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = connection.operationQueue;

    let release!: () => void;

    connection.operationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;

    try {
      return await operation();
    } finally {
      release();
    }
  }

  private requireConnectedConnection(
    serverId: string
  ): ManagedMCPConnection {
    const connection = this.connections.get(serverId);

    if (!connection || connection.status !== "connected") {
      throw new Error(
        `MCP server "${serverId}" is not connected.`
      );
    }

    return connection;
  }

  private createSnapshot(
    connection: ManagedMCPConnection
  ): MCPConnectionSnapshot {
    return {
      serverId: connection.config.id,
      serverName: connection.config.name,
      status: connection.status,
      discoveredToolCount: connection.discoveredToolCount,
      ...(connection.connectedAt !== undefined
        ? { connectedAt: connection.connectedAt }
        : {}),
      ...(connection.disconnectedAt !== undefined
        ? { disconnectedAt: connection.disconnectedAt }
        : {}),
      ...(connection.lastError !== undefined
        ? { lastError: connection.lastError }
        : {}),
      ...(connection.initializeResult.protocolVersion
        ? {
            protocolVersion:
              connection.initializeResult.protocolVersion
          }
        : {}),
      ...(connection.initializeResult.serverInfo
        ? {
            serverInfo: {
              ...connection.initializeResult.serverInfo
            }
          }
        : {}),
      ...(connection.initializeResult.capabilities
        ? {
            capabilities: {
              ...connection.initializeResult.capabilities
            }
          }
        : {})
    };
  }

  private isValidHttpUrl(
    value: string | undefined
  ): boolean {
    if (!value || typeof value !== "string") {
      return false;
    }

    try {
      const url = new URL(value);

      return (
        url.protocol === "http:" ||
        url.protocol === "https:"
      );
    } catch {
      return false;
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "MCP adapter clock returned an invalid date."
      );
    }

    return date.toISOString();
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }

  private validateId(
    value: string,
    label: string
  ): void {
    if (
      typeof value !== "string" ||
      value.trim().length === 0
    ) {
      throw new Error(`${label} must be a non-empty string.`);
    }
  }
}
// ---------------------------------------------------------------------------
// CoreToolCallObserver: observes the REAL tool calls E_2's agent makes.
//
// E_2's agent runtime logs every MCP call on its process output, tagged with the
// first 8 characters of the turn id (agents/openai-sdk/src/minimal/tools.ts):
//   [hh:mm:ss.mmm] [minimal-wallet turn=xxxxxxxx] tool.start | tool=<name> args=<json>
//   [hh:mm:ss.mmm] [minimal-wallet turn=xxxxxxxx] tool.end | tool=<name> ms=<n> ...
//   [hh:mm:ss.mmm] [minimal-wallet turn=xxxxxxxx] tool.failed | tool=<name> code=<code> ms=<n>
//   [hh:mm:ss.mmm] [minimal-wallet turn=xxxxxxxx] model.end | status=... tools=a,b!
// Arguments are already masked by core (<ConnectedWallet>, <Placeholder_...>).
// Testing never calls tools itself and never fabricates calls: only what is
// logged for the turn is reported.
// ---------------------------------------------------------------------------


const FLOW_LINE =
  /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\] \[[\w-]+ turn=([0-9A-Za-z_-]{1,8})\] ([\w.]+)(?: \| (.*))?$/;

export interface ObservedTurn {
  /** Tool calls in the order they started. */
  toolCalls: ToolCallEvidence[];
  /** Agent-reported summary from model.end / model.error, when present. */
  model?: { status: string; tools: string[]; totalTokens?: number };
  /**
   * True when turn.end was seen, or (planned runtime, which logs no turn.end) a model.end/model.error
   * with every tool call finished; false means the log may be incomplete.
   */
  complete: boolean;
  /** The turn's raw log lines as E_2 printed them. */
  lines: string[];
}

export class CoreToolCallObserver {
  private readonly lines = new Map<string, string[]>();
  private readonly waiters = new Map<string, () => void>();

  constructor(private readonly maxBufferedLinesPerWorker = 20_000) {}

  /** Feed one output line from a worker's E_2 core process. */
  ingest(workerId: string, line: string): void {
    const match = FLOW_LINE.exec(line.trim());
    if (!match) return;
    const buffer = this.lines.get(workerId) ?? [];
    buffer.push(line.trim());
    if (buffer.length > this.maxBufferedLinesPerWorker) buffer.shift();
    this.lines.set(workerId, buffer);
    if (match[3] === "turn.end") this.waiters.get(`${workerId}:${match[2]}`)?.();
  }

  /**
   * Returns the turn's tool calls and removes its lines from the buffer. Waits up
   * to `waitMs` for turn.end because output can arrive just after the reply.
   */
  async collect(workerId: string, turnId: string, waitMs = 3_000): Promise<ObservedTurn> {
    const tag = turnId.slice(0, 8);
    const key = `${workerId}:${tag}`;
    const ended = (): boolean =>
      (this.lines.get(workerId) ?? []).some((line) => FLOW_LINE.exec(line)?.[2] === tag && FLOW_LINE.exec(line)?.[3] === "turn.end");

    if (!ended()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        this.waiters.set(key, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.waiters.delete(key);
    }

    const all = this.lines.get(workerId) ?? [];
    const mine = all.filter((line) => FLOW_LINE.exec(line)?.[2] === tag);
    this.lines.set(workerId, all.filter((line) => FLOW_LINE.exec(line)?.[2] !== tag));
    return parseTurn(mine);
  }

  /** Drops everything buffered for a worker (instance stopped or restarted). */
  clear(workerId: string): void {
    this.lines.delete(workerId);
  }
}

function parseFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of text.matchAll(/(\w+)=(\S+)/g)) {
    if (match[1] !== undefined && match[2] !== undefined) fields[match[1]] = match[2];
  }
  return fields;
}

function parseTurn(lines: readonly string[]): ObservedTurn {
  const calls: ToolCallEvidence[] = [];
  const open = new Map<string, ToolCallEvidence[]>();
  let model: ObservedTurn["model"];
  let complete = false;
  const today = new Date().toISOString().slice(0, 10);

  for (const line of lines) {
    const match = FLOW_LINE.exec(line);
    if (!match) continue;
    const [, time, , event, rest = ""] = match;
    const at = `${today}T${time}Z`;

    if (event === "tool.start") {
      const tool = /tool=(\S+)/.exec(rest)?.[1] ?? "unknown";
      const rawArgs = /args=(.*)$/.exec(rest)?.[1];
      let args: Record<string, unknown> = {};
      if (rawArgs !== undefined) {
        try {
          const parsed: unknown = JSON.parse(rawArgs);
          args = parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { value: parsed };
        } catch {
          // core truncates log fields at 300 characters
          args = { _raw: rawArgs, _truncated: true };
        }
      }
      const call: ToolCallEvidence = {
        callId: `${tool}#${calls.length + 1}`,
        toolName: tool,
        arguments: args,
        status: "cancelled",
        startedAt: at,
      };
      calls.push(call);
      open.set(tool, [...(open.get(tool) ?? []), call]);
    } else if (event === "tool.end" || event === "tool.failed") {
      const fields = parseFields(rest);
      const tool = fields["tool"] ?? "unknown";
      const pending = open.get(tool) ?? [];
      const call = pending.shift() ?? (() => {
        // An end without a logged start still proves the call happened.
        const orphan: ToolCallEvidence = { callId: `${tool}#${calls.length + 1}`, toolName: tool, arguments: {}, status: "cancelled", startedAt: at };
        calls.push(orphan);
        return orphan;
      })();
      call.status = event === "tool.end" ? "success" : "failed";
      call.completedAt = at;
      if (fields["ms"] !== undefined) call.durationMs = Number(fields["ms"]);
      if (event === "tool.failed") {
        call.error = { code: fields["code"] ?? "TOOL_FAILED", message: `${tool} failed (${fields["code"] ?? "unknown"})` };
      }
    } else if (event === "model.end" || event === "model.error") {
      const fields = parseFields(rest);
      const tools = (fields["tools"] ?? "none") === "none" ? [] : (fields["tools"] ?? "").split(",");
      // The planned runtime logs one model.end per subtask within a turn (e.g. s1 reads a page, s2 pays):
      // merge them, so the summary covers the whole turn. Status is the last subtask's; tokens are summed.
      const tokens = fields["totalTokens"] !== undefined ? Number(fields["totalTokens"]) : undefined;
      const total = tokens === undefined ? model?.totalTokens : (model?.totalTokens ?? 0) + tokens;
      model = {
        status: event === "model.error" ? "error" : fields["status"] ?? "unknown",
        tools: [...(model?.tools ?? []), ...tools],
        ...(total !== undefined ? { totalTokens: total } : {}),
      };
    } else if (event === "turn.end") {
      complete = true;
    }
  }

  // The planned runtime reuses the builder's model.start/model.end lines but logs no turn.end.
  // The log is collected after the chat reply, so a model.end with no tool call still open means
  // the agent loop finished.
  if (!complete && model !== undefined && calls.every((call) => call.completedAt !== undefined)) complete = true;

  return { toolCalls: calls, ...(model ? { model } : {}), complete, lines: [...lines] };
}
