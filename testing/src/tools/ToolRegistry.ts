
export interface ToolServerRegistration {
  id: string;
  name: string;
}

export interface MCPToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface MCPToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: MCPToolAnnotations;
  meta?: Record<string, unknown>;
}

export interface RegisteredTool {
  qualifiedName: string;
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: MCPToolAnnotations;
  meta?: Record<string, unknown>;
  registeredAt: string;
}

export interface ToolRegistrySnapshot {
  revision: number;
  servers: ToolServerRegistration[];
  tools: RegisteredTool[];
}

export interface ToolRegistryOptions {
  clock?: () => Date;
}

export class ToolRegistry {
  private readonly servers = new Map<string, ToolServerRegistration>();

  private readonly tools = new Map<
    string,
    Map<string, RegisteredTool>
  >();

  private revision = 0;

  private readonly clock: () => Date;

  constructor(options: ToolRegistryOptions = {}) {
    this.clock = options.clock ?? (() => new Date());

    if (typeof this.clock !== "function") {
      throw new Error("Tool registry clock must be a function.");
    }
  }

  registerServer(server: ToolServerRegistration): void {
    this.validateServer(server);

    if (this.servers.has(server.id)) {
      throw new Error(
        `MCP server is already registered: ${server.id}`
      );
    }

    this.servers.set(server.id, {
      id: server.id,
      name: server.name
    });

    this.tools.set(server.id, new Map());

    this.revision += 1;
  }

  unregisterServer(serverId: string): boolean {
    this.validateId(serverId, "Server ID");

    if (!this.servers.has(serverId)) {
      return false;
    }

    this.servers.delete(serverId);
    this.tools.delete(serverId);

    this.revision += 1;

    return true;
  }

  registerTool(
    serverId: string,
    definition: MCPToolDefinition
  ): RegisteredTool {
    const server = this.requireServer(serverId);
    const normalized = this.normalizeTool(server, definition);
    const serverTools = this.tools.get(serverId)!;

    if (serverTools.has(normalized.name)) {
      throw new Error(
        `Tool "${normalized.name}" is already registered by server "${serverId}".`
      );
    }

    serverTools.set(normalized.name, normalized);

    this.revision += 1;

    return this.cloneRegisteredTool(normalized);
  }

  registerTools(
    serverId: string,
    definitions: readonly MCPToolDefinition[]
  ): RegisteredTool[] {
    const server = this.requireServer(serverId);

    if (!Array.isArray(definitions)) {
      throw new Error("Tool definitions must be an array.");
    }

    const serverTools = this.tools.get(serverId)!;
    const batchNames = new Set<string>();

    const normalizedTools = definitions.map((definition) => {
      const normalized = this.normalizeTool(server, definition);

      if (
        serverTools.has(normalized.name) ||
        batchNames.has(normalized.name)
      ) {
        throw new Error(
          `Duplicate tool registration: "${normalized.name}" on server "${serverId}".`
        );
      }

      batchNames.add(normalized.name);

      return normalized;
    });

    for (const tool of normalizedTools) {
      serverTools.set(tool.name, tool);
    }

    if (normalizedTools.length > 0) {
      this.revision += 1;
    }

    return normalizedTools.map((tool) =>
      this.cloneRegisteredTool(tool)
    );
  }

  replaceServerTools(
    serverId: string,
    definitions: readonly MCPToolDefinition[]
  ): RegisteredTool[] {
    const server = this.requireServer(serverId);

    if (!Array.isArray(definitions)) {
      throw new Error("Tool definitions must be an array.");
    }

    const batchNames = new Set<string>();

    const normalizedTools = definitions.map((definition) => {
      const normalized = this.normalizeTool(server, definition);

      if (batchNames.has(normalized.name)) {
        throw new Error(
          `Duplicate tool name in refreshed discovery: "${normalized.name}".`
        );
      }

      batchNames.add(normalized.name);

      return normalized;
    });

    const replacement = new Map<string, RegisteredTool>();

    for (const tool of normalizedTools) {
      replacement.set(tool.name, tool);
    }

    this.tools.set(serverId, replacement);

    this.revision += 1;

    return normalizedTools.map((tool) =>
      this.cloneRegisteredTool(tool)
    );
  }

  removeTool(
    serverId: string,
    toolName: string
  ): boolean {
    this.validateId(serverId, "Server ID");
    this.validateId(toolName, "Tool name");

    const serverTools = this.tools.get(serverId);

    if (!serverTools) {
      return false;
    }

    const removed = serverTools.delete(toolName);

    if (removed) {
      this.revision += 1;
    }

    return removed;
  }

  getTool(
    toolName: string,
    serverId?: string
  ): RegisteredTool | undefined {
    this.validateId(toolName, "Tool name");

    if (serverId !== undefined) {
      this.validateId(serverId, "Server ID");

      const tool = this.tools.get(serverId)?.get(toolName);

      return tool
        ? this.cloneRegisteredTool(tool)
        : undefined;
    }

    const matches: RegisteredTool[] = [];

    for (const serverTools of this.tools.values()) {
      const tool = serverTools.get(toolName);

      if (tool) {
        matches.push(tool);
      }
    }

    if (matches.length > 1) {
      throw new Error(
        `Tool name "${toolName}" is ambiguous. Specify its MCP server ID.`
      );
    }

    return matches.length === 1
      ? this.cloneRegisteredTool(matches[0]!)
      : undefined;
  }

  getToolByQualifiedName(
    qualifiedName: string
  ): RegisteredTool | undefined {
    this.validateId(qualifiedName, "Qualified tool name");

    const separator = qualifiedName.indexOf("::");

    if (separator === -1) {
      throw new Error(
        "Qualified tool name must use the server::tool format."
      );
    }

    let serverId: string;
    let toolName: string;

    try {
      serverId = decodeURIComponent(
        qualifiedName.slice(0, separator)
      );

      toolName = decodeURIComponent(
        qualifiedName.slice(separator + 2)
      );
    } catch {
      throw new Error("Invalid qualified tool name encoding.");
    }

    return this.getTool(toolName, serverId);
  }

  hasTool(
    toolName: string,
    serverId?: string
  ): boolean {
    return this.getTool(toolName, serverId) !== undefined;
  }

  listTools(serverId?: string): RegisteredTool[] {
    if (serverId !== undefined) {
      this.validateId(serverId, "Server ID");

      const serverTools = this.tools.get(serverId);

      if (!serverTools) {
        return [];
      }

      return Array.from(serverTools.values()).map((tool) =>
        this.cloneRegisteredTool(tool)
      );
    }

    const result: RegisteredTool[] = [];

    for (const serverTools of this.tools.values()) {
      for (const tool of serverTools.values()) {
        result.push(this.cloneRegisteredTool(tool));
      }
    }

    return result;
  }

  listServers(): ToolServerRegistration[] {
    return Array.from(this.servers.values()).map((server) => ({
      ...server
    }));
  }

  getServer(
    serverId: string
  ): ToolServerRegistration | undefined {
    this.validateId(serverId, "Server ID");

    const server = this.servers.get(serverId);

    return server ? { ...server } : undefined;
  }

  getSnapshot(): ToolRegistrySnapshot {
    return {
      revision: this.revision,
      servers: this.listServers(),
      tools: this.listTools()
    };
  }

  getRevision(): number {
    return this.revision;
  }

  clear(): void {
    if (this.servers.size === 0) {
      return;
    }

    this.servers.clear();
    this.tools.clear();

    this.revision += 1;
  }

  private normalizeTool(
    server: ToolServerRegistration,
    definition: MCPToolDefinition
  ): RegisteredTool {
    this.validateToolDefinition(definition);

    const normalized: RegisteredTool = {
      qualifiedName: this.createQualifiedName(
        server.id,
        definition.name
      ),
      serverId: server.id,
      serverName: server.name,
      name: definition.name,
      inputSchema: this.cloneJsonObject(
        definition.inputSchema
      ),
      registeredAt: this.getTimestamp()
    };

    if (definition.description !== undefined) {
      normalized.description = definition.description;
    }

    if (definition.outputSchema !== undefined) {
      normalized.outputSchema = this.cloneJsonObject(
        definition.outputSchema
      );
    }

    if (definition.annotations !== undefined) {
      normalized.annotations = {
        ...definition.annotations
      };
    }

    if (definition.meta !== undefined) {
      normalized.meta = this.cloneJsonObject(
        definition.meta
      );
    }

    return normalized;
  }

  private validateServer(
    server: ToolServerRegistration
  ): void {
    if (!server || typeof server !== "object") {
      throw new Error("Invalid MCP server registration.");
    }

    this.validateId(server.id, "Server ID");
    this.validateId(server.name, "Server name");
  }

  private validateToolDefinition(
    definition: MCPToolDefinition
  ): void {
    if (!definition || typeof definition !== "object") {
      throw new Error("Invalid MCP tool definition.");
    }

    this.validateId(definition.name, "Tool name");

    if (
      definition.description !== undefined &&
      typeof definition.description !== "string"
    ) {
      throw new Error(
        `Invalid description for tool "${definition.name}".`
      );
    }

    if (
      !definition.inputSchema ||
      typeof definition.inputSchema !== "object" ||
      Array.isArray(definition.inputSchema)
    ) {
      throw new Error(
        `Tool "${definition.name}" must have an object input schema.`
      );
    }

    if (
      definition.outputSchema !== undefined &&
      (
        !definition.outputSchema ||
        typeof definition.outputSchema !== "object" ||
        Array.isArray(definition.outputSchema)
      )
    ) {
      throw new Error(
        `Tool "${definition.name}" has an invalid output schema.`
      );
    }

    if (
      definition.annotations !== undefined &&
      (
        !definition.annotations ||
        typeof definition.annotations !== "object" ||
        Array.isArray(definition.annotations)
      )
    ) {
      throw new Error(
        `Tool "${definition.name}" has invalid annotations.`
      );
    }

    if (
      definition.meta !== undefined &&
      (
        !definition.meta ||
        typeof definition.meta !== "object" ||
        Array.isArray(definition.meta)
      )
    ) {
      throw new Error(
        `Tool "${definition.name}" has invalid metadata.`
      );
    }

    if (definition.annotations) {
      const booleanFields = [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint"
      ] as const;

      for (const field of booleanFields) {
        const value = definition.annotations[field];

        if (value !== undefined && typeof value !== "boolean") {
          throw new Error(
            `Invalid annotation "${field}" for tool "${definition.name}".`
          );
        }
      }

      if (
        definition.annotations.title !== undefined &&
        typeof definition.annotations.title !== "string"
      ) {
        throw new Error(
          `Invalid title annotation for tool "${definition.name}".`
        );
      }
    }
  }

  private requireServer(
    serverId: string
  ): ToolServerRegistration {
    this.validateId(serverId, "Server ID");

    const server = this.servers.get(serverId);

    if (!server) {
      throw new Error(
        `MCP server is not registered: ${serverId}`
      );
    }

    return server;
  }

  private createQualifiedName(
    serverId: string,
    toolName: string
  ): string {
    return `${encodeURIComponent(serverId)}::${encodeURIComponent(toolName)}`;
  }

  private cloneRegisteredTool(
    tool: RegisteredTool
  ): RegisteredTool {
    const clone: RegisteredTool = {
      qualifiedName: tool.qualifiedName,
      serverId: tool.serverId,
      serverName: tool.serverName,
      name: tool.name,
      inputSchema: this.cloneJsonObject(tool.inputSchema),
      registeredAt: tool.registeredAt
    };

    if (tool.description !== undefined) {
      clone.description = tool.description;
    }

    if (tool.outputSchema !== undefined) {
      clone.outputSchema = this.cloneJsonObject(
        tool.outputSchema
      );
    }

    if (tool.annotations !== undefined) {
      clone.annotations = { ...tool.annotations };
    }

    if (tool.meta !== undefined) {
      clone.meta = this.cloneJsonObject(tool.meta);
    }

    return clone;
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
        throw new Error("Tool metadata contains a non-finite number.");
      }

      return value;
    }

    if (typeof value !== "object") {
      throw new Error(
        "Tool metadata must contain only JSON-compatible values."
      );
    }

    if (ancestors.has(value)) {
      throw new Error("Tool metadata contains a circular reference.");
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
          "Tool metadata must contain only plain objects."
        );
      }

      const clone: Record<string, unknown> = {};

      for (const [key, item] of Object.entries(value)) {
        clone[key] = this.cloneJsonValue(item, ancestors);
      }

      return clone;
    } finally {
      ancestors.delete(value);
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Tool registry clock returned an invalid date."
      );
    }

    return date.toISOString();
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
