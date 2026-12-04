import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { AgentRuntime, EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { WorkerInstanceProvider } from "../scheduler/InstanceManager.js";
import type { AnvilManager } from "../anvil/AnvilManager.js";
import type { AnvilSnapshotManager } from "../anvil/AnvilSnapshotManager.js";
import type {
  DatabaseResetter,
  WorkerApplicationLifecycle,
  WorkerDatabasePaths,
} from "../isolation/StateIsolator.js";
import type { PortManager, PortReservation } from "./PortManager.js";
import type { ProcessManager } from "./ProcessManager.js";
import type { ResourceCleanupManager } from "./ResourceCleanupManager.js";
import type { PlatformAdapter } from "./platforms/PlatformAdapter.js";
import { RunLog, log as runLog } from "../logging/RunLog.js";

export interface WorkerLifecycleOperations {
  start(
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig
  ): Promise<InstanceContext>;

  stop(
    instance: InstanceContext
  ): Promise<void>;
}


export interface WorkerLifecycleManagerOptions {
  operations: WorkerLifecycleOperations;
}

export class WorkerLifecycleManager implements WorkerInstanceProvider {
  private readonly operations: WorkerLifecycleOperations;
  /**
   * Started instances that finished a test case and can serve the next one. Core and Anvil
   * start once per worker per run instead of once per test case (startup is ~50 s, mostly the
   * firewall model warmup). Each repetition still resets Anvil and uses a new wallet/user, so
   * cases stay isolated; "full" isolation still restarts core per repetition. All instances,
   * idle or not, are stopped by operations.stopAll() at the end of the run.
   */
  private readonly idle: InstanceContext[] = [];

  constructor(options: WorkerLifecycleManagerOptions) {
    this.operations = options.operations;
  }

    async acquire(input: {
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<InstanceContext> {
    while (this.idle.length > 0) {
      const reused = this.idle.shift()!;
      if (await isCoreReady(reused)) {
        runLog(`reusing running instance ${reused.workerId} (core ${reused.application.baseUrl})`);
        return reused;
      }
      runLog(`idle instance ${reused.workerId} is not ready; stopping it and starting a new one`, "WARN");
      await this.operations.stop(reused).catch(() => undefined);
    }

    const instance = await this.operations.start(
      input.frameworkConfig,
      input.environmentConfig
    );

    if (
      !instance.id?.trim() ||
      !instance.workerId?.trim() ||
      instance.status !== "ready"
    ) {
      throw new Error(
        "Worker lifecycle operations returned an invalid or unready instance."
      );
    }

    return instance;
  }

    async release(instance: InstanceContext): Promise<void> {
    if (!instance?.id?.trim()) {
      throw new Error(
        "A valid worker instance is required for release."
      );
    }

    // Kept running for the next test case; a broken one is replaced on the next acquire.
    if (instance.status === "ready") {
      this.idle.push(instance);
      return;
    }
    await this.operations.stop(instance);
  }
}

async function isCoreReady(instance: InstanceContext): Promise<boolean> {
  try {
    // Same endpoint waitUntilReady uses at startup (core mounts health routes under /health).
    const response = await fetch(`${instance.application.baseUrl}/health/ready`, { signal: AbortSignal.timeout(5000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 7.1 InstanceWorkspaceBuilder
//
// E_2's MCP tool process reads core/.env only (it does not inherit the parent
// environment), so per-instance ports, databases and RPC can only reach the
// tools through a per-instance core/.env. Each instance therefore runs from an
// unmodified COPY of core/src and agents/openai-sdk/src under
// <dataRoot>/instances/instance-<slot>/, with node_modules linked to the
// originals and generated .env files. The E_2 tree itself is never written.
// ---------------------------------------------------------------------------

export interface InstanceWorkspacePorts {
  httpPort: number;
  anvilRpcUrl: string;
  simulatorPort?: number;
}

export interface InstanceWorkspace {
  root: string;
  coreDirectory: string;
  agentDirectory: string;
  dataDirectory: string;
  logDirectory: string;
  appDatabasePath: string;
  vaultDatabasePath: string;
  /** Values testing set in the generated core/.env (no secrets). */
  overrides: Record<string, string>;
  /** E_2's configured agent model (agents .env OPENAI_MODEL), for result metadata only. */
  agentModel?: string;
}

export interface InstanceWorkspaceBuilderOptions {
  /** E_2 core package (EnvironmentConfig.appWorkingDirectory, resolved). */
  coreSourceDirectory: string;
  /** <dataRoot>/instances */
  instancesRoot: string;
  platformAdapter: PlatformAdapter;
  /** EnvironmentConfig.agentRuntime; unset = core/.env's CHAT_AGENT_MODULE. */
  agentRuntime?: AgentRuntime;
}

/** Runtime entry points, relative to core/ (same paths core's http:minimal / http:planned use). */
const MINIMAL_RUNTIME_MODULE = "../agents/openai-sdk/src/minimal/chat-runtime.ts";
const PLANNED_RUNTIME_MODULE = "../agents/openai-sdk/src/planned/chat-runtime.ts";
function agentRuntimeModule(runtime: AgentRuntime): string {
  return runtime === "planned" ? PLANNED_RUNTIME_MODULE : MINIMAL_RUNTIME_MODULE;
}

/** Files copied next to src/ so tsx and the ESM loader see the same package. */
const PACKAGE_FILES = ["package.json", "tsconfig.json"];

export class InstanceWorkspaceBuilder {
  constructor(private readonly options: InstanceWorkspaceBuilderOptions) {}

  async build(input: {
    slot: number;
    chainId: number;
    host: string;
    ports: InstanceWorkspacePorts;
  }): Promise<InstanceWorkspace> {
    const coreSource = path.resolve(this.options.coreSourceDirectory);
    const coreEnv = await readEnvFile(path.join(coreSource, ".env"));

    // Agent runtime: testing's TEST_AGENT_RUNTIME if set, else core's own CHAT_AGENT_MODULE.
    const agentModule = path.resolve(
      coreSource,
      this.options.agentRuntime !== undefined
        ? agentRuntimeModule(this.options.agentRuntime)
        : coreEnv.get("CHAT_AGENT_MODULE") ?? MINIMAL_RUNTIME_MODULE,
    );
    const agentSource = packageRootOf(agentModule);
    const agentModuleRelative = path.relative(agentSource, agentModule);

    // Workspace mirrors E_2's layout (<root>/core, <root>/agents/openai-sdk) so the
    // agent's relative imports of ../../../../core/src keep resolving.
    const root = path.join(this.options.instancesRoot, `instance-${input.slot}`);
    const coreDirectory = path.join(root, "core");
    const agentDirectory = path.join(
      root,
      path.relative(path.dirname(coreSource), agentSource),
    );
    const dataDirectory = path.join(root, "data");
    const logDirectory = path.join(root, "logs");

    // A reused slot starts clean: fresh code copy and no databases from the previous test case.
    // Retries cover transient Windows locks (e.g. OneDrive or antivirus scanning the copy).
    const removal = { recursive: true, force: true, maxRetries: 10, retryDelay: 300 } as const;
    await rm(path.join(root, "core"), removal);
    await rm(path.join(root, "agents"), removal);
    await rm(dataDirectory, removal);
    await mkdir(dataDirectory, { recursive: true });
    await mkdir(logDirectory, { recursive: true });

    await copyPackage(coreSource, coreDirectory);
    await copyPackage(agentSource, agentDirectory);

    const firewallProject = path.resolve(
      coreSource,
      coreEnv.get("FIREWALL_PROJECT_DIR") ?? "../input_firewall",
    );
    const appDatabasePath = path.join(dataDirectory, "app.db");
    const vaultDatabasePath = path.join(dataDirectory, "vault.db");

    const overrides: Record<string, string> = {
      HTTP_HOST: input.host,
      HTTP_PORT: String(input.ports.httpPort),
      APP_DB_PATH: appDatabasePath,
      VAULT_DB_PATH: vaultDatabasePath,
      [`RPC_URL_${input.chainId}`]: input.ports.anvilRpcUrl,
      AUTH_RPC_URL: input.ports.anvilRpcUrl,
      AUTH_CHAIN_IDS: String(input.chainId),
      AUTH_SIWE_DOMAIN: `${input.host}:${input.ports.httpPort}`,
      FIREWALL_PROJECT_DIR: firewallProject,
      FIREWALL_PYTHON_BIN: this.options.platformAdapter.virtualEnvPython(
        path.join(firewallProject, ".venv"),
      ),
      CHAT_AGENT_MODULE: path.join(agentDirectory, agentModuleRelative),
      LOG_FILE: path.join(logDirectory, "core-app.log"),
      // E_2's transaction simulator forks a chain of its own. Point it at this instance's
      // Anvil and chain, not the developer's .env (e.g. a Sepolia fork), so proposals made
      // on the test chain do not fail with CHAIN_MISMATCH.
      SIMULATOR_FORK_URL: input.ports.anvilRpcUrl,
      SIMULATOR_CHAIN_ID: String(input.chainId),
      SIMULATOR_HOST: input.host,
      ...(input.ports.simulatorPort !== undefined
        ? { SIMULATOR_PORT: String(input.ports.simulatorPort) }
        : {}),
    };

    await writeEnvFile(path.join(coreDirectory, ".env"), coreEnv, overrides);

    // The agent spawns the MCP tools from MCP_CWD; point it at the workspace core.
    const agentEnv = await readEnvFile(path.join(agentSource, ".env"));
    const agentOverrides: Record<string, string> = {};
    for (const [testingName, agentName] of [
      ["TEST_AGENT_OPENAI_API_KEY", "OPENAI_API_KEY"],
      ["TEST_AGENT_OPENAI_BASE_URL", "OPENAI_BASE_URL"],
      ["TEST_AGENT_OPENAI_MODEL", "OPENAI_MODEL"],
    ] as const) {
      const value = process.env[testingName]?.trim();
      if (value) agentOverrides[agentName] = value;
    }
    await writeEnvFile(path.join(agentDirectory, ".env"), agentEnv, {
      ...agentOverrides,
      MCP_CWD: coreDirectory,
      CORE_ROOT: coreDirectory,
    });

    const agentModel = (agentOverrides["OPENAI_MODEL"] ?? agentEnv.get("OPENAI_MODEL"))?.replace(/^["']|["']$/g, "");

    return {
      ...(agentModel ? { agentModel } : {}),
      root,
      coreDirectory,
      agentDirectory,
      dataDirectory,
      logDirectory,
      appDatabasePath,
      vaultDatabasePath,
      overrides,
    };
  }
}

async function copyPackage(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true });
  await cp(path.join(source, "src"), path.join(target, "src"), { recursive: true });
  for (const file of PACKAGE_FILES) {
    const from = path.join(source, file);
    if (await exists(from)) {
      await cp(from, path.join(target, file));
    }
  }
  // Junction on Windows (no admin rights needed), symlink elsewhere.
  await symlink(
    path.join(source, "node_modules"),
    path.join(target, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function packageRootOf(file: string): string {
  let directory = path.dirname(file);
  while (path.basename(directory) !== "src") {
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(`Cannot find the package root of ${file}.`);
    }
    directory = parent;
  }
  return path.dirname(directory);
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Ordered KEY -> raw value lines of a dotenv file (comments dropped). Values are never logged. */
async function readEnvFile(file: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  if (!(await exists(file))) {
    return entries;
  }
  for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (match?.[1] !== undefined) {
      entries.set(match[1], (match[2] ?? "").trim());
    }
  }
  return entries;
}

async function writeEnvFile(
  file: string,
  base: Map<string, string>,
  overrides: Record<string, string>,
): Promise<void> {
  const merged = new Map(base);
  for (const [key, value] of Object.entries(overrides)) {
    merged.set(key, JSON.stringify(value));
  }
  const body = [
    "# Generated by the testing framework for one instance. Contains copied secrets; never commit.",
    ...Array.from(merged, ([key, value]) => `${key}=${value}`),
    "",
  ].join("\n");
  await writeFile(file, body, { encoding: "utf8", mode: 0o600 });
}

// ---------------------------------------------------------------------------
// 7.2 E2WorkerOperations: start/stop one isolated instance (Anvil + core)
// and the stop/reset/restart hooks StateIsolator uses between repetitions.
// ---------------------------------------------------------------------------

export interface E2WorkerOperationsOptions {
  portManager: PortManager;
  processManager: ProcessManager;
  cleanupManager: ResourceCleanupManager;
  anvilManager: AnvilManager;
  anvilSnapshotManager: AnvilSnapshotManager;
  platformAdapter: PlatformAdapter;
  workspaceBuilder: InstanceWorkspaceBuilder;
  /** Lines from the instance's core process (tool evidence is parsed from these). */
  onApplicationOutput?: (instance: InstanceContext, line: string) => void;
}

/** First port tried for E_2's simulator fork; kept clear of the Anvil (8545+) and core (8787+) ranges. */
const SIMULATOR_BASE_PORT = 9545;

interface RunningInstance {
  slot: number;
  instance: InstanceContext;
  workspace: InstanceWorkspace;
  httpPort: PortReservation;
  simulatorPort: PortReservation;
  frameworkConfig: FrameworkConfig;
  environmentConfig: EnvironmentConfig;
  application: ChildProcess | undefined;
  cleanupOwnerId: string;
}

export class E2WorkerOperations
  implements WorkerLifecycleOperations, WorkerApplicationLifecycle, DatabaseResetter
{
  private readonly usedSlots = new Set<number>();
  private readonly running = new Map<string, RunningInstance>();

  constructor(private readonly options: E2WorkerOperationsOptions) {}

  async start(
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig,
  ): Promise<InstanceContext> {
    const slot = this.acquireSlot();
    const workerId = `worker-${slot}`;
    const cleanupOwnerId = `${workerId}:e2:${randomUUID()}`;
    const host = environmentConfig.anvilHost;
    let anvilStarted = false;

    try {
      const anvil = await this.options.anvilManager.start({
        workerId,
        frameworkConfig,
        environmentConfig,
      });
      anvilStarted = true;
      runLog(`anvil started: ${anvil.endpoint} (pid ${anvil.process.pid ?? "?"})`);

      const httpPort = await this.allocatePort(workerId, "core-http", frameworkConfig.appPort, host);
      this.options.cleanupManager.register(cleanupOwnerId, {
        resourceId: `core-http-port-${workerId}`,
        resourceType: "core-http-port",
        cleanup: () => this.options.portManager.release(httpPort),
      });

      // Own port for E_2's simulator fork, so instances never share it (or an Anvil port).
      const simulatorPort = await this.allocatePort(workerId, "core-simulator", SIMULATOR_BASE_PORT, host);
      this.options.cleanupManager.register(cleanupOwnerId, {
        resourceId: `core-simulator-port-${workerId}`,
        resourceType: "core-simulator-port",
        cleanup: () => this.options.portManager.release(simulatorPort),
      });

      const workspace = await this.options.workspaceBuilder.build({
        slot,
        chainId: environmentConfig.chainId,
        host,
        ports: { httpPort: httpPort.port, anvilRpcUrl: anvil.endpoint, simulatorPort: simulatorPort.port },
      });
      runLog(`simulator: forks ${anvil.endpoint} (chain ${environmentConfig.chainId}) on port ${simulatorPort.port}`);

      const instance: InstanceContext = {
        id: randomUUID(),
        workerId,
        status: "initializing",
        createdAt: new Date().toISOString(),
        application: {
          host,
          port: httpPort.port,
          baseUrl: `http://${host}:${httpPort.port}`,
          databasePath: workspace.appDatabasePath,
          vaultDatabasePath: workspace.vaultDatabasePath,
        },
        anvil: {
          processId: anvil.process.pid ?? 0,
          host,
          port: anvil.port,
          rpcUrl: anvil.endpoint,
          chainId: environmentConfig.chainId,
        },
        mcp: { transport: "stdio", status: "starting" },
        resources: {
          workingDirectory: workspace.coreDirectory,
          dataDirectory: workspace.dataDirectory,
          logDirectory: workspace.logDirectory,
        },
      };

      const entry: RunningInstance = {
        slot,
        instance,
        workspace,
        httpPort,
        simulatorPort,
        frameworkConfig,
        environmentConfig,
        application: undefined,
        cleanupOwnerId,
      };
      this.running.set(workerId, entry);

      runLog(`workspace ready: ${workspace.coreDirectory}`);
      runLog(`starting core on port ${httpPort.port}`);
      await this.startApplication(entry);
      runLog("core ready");
      await this.options.anvilSnapshotManager.createBaseline(workerId);
      runLog("anvil baseline snapshot created");

      instance.status = "ready";
      instance.startedAt = new Date().toISOString();
      return instance;
    } catch (error) {
      await this.teardown(workerId, cleanupOwnerId, anvilStarted);
      this.usedSlots.delete(slot);
      throw error;
    }
  }

  async stop(instance: InstanceContext): Promise<void> {
    const entry = this.requireRunning(instance);
    entry.instance.status = "stopping";
    try {
      await this.teardown(entry.instance.workerId, entry.cleanupOwnerId, true);
    } finally {
      entry.instance.status = "stopped";
      entry.instance.stoppedAt = new Date().toISOString();
      this.usedSlots.delete(entry.slot);
    }
  }

  /** WorkerApplicationLifecycle: core must be down before its databases are reset. */
  async stopApplicationServices(instance: InstanceContext): Promise<void> {
    const entry = this.requireRunning(instance);
    runLog("stopping core (state reset)");
    if (entry.application) {
      await this.options.processManager.stop(
        entry.application,
        entry.frameworkConfig.anvilShutdownTimeoutMs,
      );
      entry.application = undefined;
    }
    entry.instance.mcp.status = "disconnected";
  }

  async restartApplicationServices(instance: InstanceContext): Promise<InstanceContext> {
    const entry = this.requireRunning(instance);
    runLog("restarting core");
    await this.startApplication(entry);
    runLog("core ready");
    return entry.instance;
  }

  /** DatabaseResetter: deletes exactly the two instance databases (and their journals). */
  async reset(paths: WorkerDatabasePaths): Promise<void> {
    const entry = this.running.get(paths.workerId);
    if (
      !entry ||
      entry.instance.id !== paths.instanceId ||
      entry.workspace.appDatabasePath !== paths.applicationDatabasePath ||
      entry.workspace.vaultDatabasePath !== paths.vaultDatabasePath
    ) {
      throw new Error(`Refusing to reset databases that do not belong to ${paths.workerId}.`);
    }
    if (entry.application) {
      throw new Error("Refusing to reset databases while the application is running.");
    }
    runLog(`deleting databases: ${paths.applicationDatabasePath}, ${paths.vaultDatabasePath}`);
    for (const database of [paths.applicationDatabasePath, paths.vaultDatabasePath]) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        await rm(database + suffix, { force: true });
      }
    }
  }

  getWorkspace(workerId: string): InstanceWorkspace | undefined {
    return this.running.get(workerId)?.workspace;
  }

  /** Emergency teardown (Ctrl+C, fatal error): stops every instance this pool started. */
  async stopAll(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.running.values(), (entry) => this.stop(entry.instance)),
    );
  }

  private async startApplication(entry: RunningInstance): Promise<void> {
    const { environmentConfig, frameworkConfig, workspace, instance } = entry;
    // Testing's overrides also go into the process env: Node's --env-file never
    // overrides variables that already exist, so the parent shell cannot leak in.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...environmentConfig.appEnvironmentVariables,
      ...workspace.overrides,
    };
    const resolved = this.options.platformAdapter.resolveCommand(
      environmentConfig.appStartCommand,
      environmentConfig.appStartArgs,
    );

    // The port reservation is a listening probe; free it right before core binds it.
    for (const reservation of [entry.httpPort, entry.simulatorPort]) {
      if (reservation.server.listening) {
        await new Promise<void>((resolve) => reservation.server.close(() => resolve()));
      }
    }

    const child = await this.options.processManager.start({
      command: resolved.command,
      args: resolved.args,
      cwd: workspace.coreDirectory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    entry.application = child;
    instance.application.processId = child.pid ?? 0;

    const log = createWriteStream(path.join(workspace.logDirectory, "core.log"), { flags: "a" });
    let tail = "";
    const partial = { stdout: "", stderr: "" };
    let readingAllowlist: string[] | undefined;
    let sawRuntimeReady = false;
    const captureAllowlist = (clean: string): void => {
      if (/INFO: chat agent runtime ready/.test(clean)) {
        sawRuntimeReady = true;
        return;
      }
      if (!sawRuntimeReady) return;
      const model = /^\s+model: "([^"]+)"/.exec(clean)?.[1];
      if (model && readingAllowlist === undefined) instance.mcp.agentModel = model;
      if (readingAllowlist === undefined && /^\s+tools: \[\s*$/.test(clean)) {
        readingAllowlist = [];
      } else if (readingAllowlist !== undefined) {
        const name = /^\s+"([^"]+)",?\s*$/.exec(clean)?.[1];
        if (name) {
          readingAllowlist.push(name);
        } else if (/^\s+\]\s*$/.test(clean)) {
          instance.mcp.allowedTools = readingAllowlist;
          runLog(`agent allowlist (${readingAllowlist.length}): ${readingAllowlist.join(", ")}`);
          readingAllowlist = undefined;
          sawRuntimeReady = false;
        }
      } else if (/^\[[\d:.]+\] \w+:/.test(clean)) {
        sawRuntimeReady = false;
      }
    };
    const emitLine = (line: string, stream: "stdout" | "stderr" = "stdout"): void => {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, "");
      if (!clean.trim()) return;
      captureAllowlist(clean);
      RunLog.current?.coreLine(instance.workerId, stream === "stderr" ? `[stderr] ${clean}` : clean);
      this.options.onApplicationOutput?.(instance, clean);
    };
    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      log.write(text);
      tail = (tail + text).slice(-8192);
      const lines = (partial[stream] + text).split(/\r?\n/);
      partial[stream] = lines.pop() ?? "";
      for (const line of lines) emitLine(line, stream);
    };
    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));
    child.once("close", (code) => {
      if (partial.stdout) emitLine(partial.stdout);
      if (partial.stderr) emitLine(partial.stderr, "stderr");
      RunLog.current?.coreLine(instance.workerId, `[framework] core process exited (code ${code ?? "signal"})`);
      log.end();
    });

    try {
      await this.waitUntilReady(child, instance.application.baseUrl, frameworkConfig.appStartupTimeoutMs, () => tail);
      instance.mcp.status = "connected";
      instance.lastHealthCheckAt = new Date().toISOString();
    } catch (error) {
      await this.options.processManager.stop(child, frameworkConfig.anvilShutdownTimeoutMs).catch(() => undefined);
      entry.application = undefined;
      instance.mcp.status = "failed";
      throw error;
    }
  }

  /** core answers /health/ready with 200 once its firewall worker is ready. */
  private async waitUntilReady(
    child: ChildProcess,
    baseUrl: string,
    timeoutMs: number,
    tail: () => string,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `E_2 core exited during startup (code ${child.exitCode}). Last output:\n${redactTail(tail())}`,
        );
      }
      try {
        const response = await fetch(`${baseUrl}/health/ready`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) return;
      } catch {
        // Not listening yet.
      }
      await delay(500);
    }
    throw new Error(
      `E_2 core was not ready within ${timeoutMs} ms at ${baseUrl}. Last output:\n${redactTail(tail())}`,
    );
  }

  private async allocatePort(
    ownerId: string,
    resourceName: string,
    basePort: number,
    host: string,
  ): Promise<PortReservation> {
    for (let candidate = basePort; candidate <= 65_535; candidate++) {
      try {
        return await this.options.portManager.allocate({ ownerId, resourceName, preferredPort: candidate, host });
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code !== "EADDRINUSE" && !(error instanceof Error && /already registered/.test(error.message))) {
          throw error;
        }
      }
    }
    throw new Error(`No free port for ${resourceName} at or above ${basePort}.`);
  }

  private async teardown(workerId: string, cleanupOwnerId: string, anvilStarted: boolean): Promise<void> {
    const entry = this.running.get(workerId);
    const failures: string[] = [];
    if (entry?.application) {
      await this.options.processManager
        .stop(entry.application, entry.frameworkConfig.anvilShutdownTimeoutMs)
        .catch((error: unknown) => failures.push(`core: ${String(error)}`));
      entry.application = undefined;
    }
    const cleanup = await this.options.cleanupManager.cleanup(cleanupOwnerId);
    failures.push(...cleanup.failures.map((failure) => `${failure.resourceType}: ${failure.error}`));
    this.options.anvilSnapshotManager.releaseBaseline(workerId);
    if (anvilStarted) {
      await this.options.anvilManager
        .stop(workerId)
        .catch((error: unknown) => failures.push(`anvil: ${String(error)}`));
    }
    this.running.delete(workerId);
    if (failures.length > 0) {
      throw new Error(`Cleanup of ${workerId} was incomplete: ${failures.join("; ")}`);
    }
  }

  private acquireSlot(): number {
    let slot = 1;
    while (this.usedSlots.has(slot)) slot++;
    this.usedSlots.add(slot);
    return slot;
  }

  private requireRunning(instance: InstanceContext): RunningInstance {
    const entry = this.running.get(instance.workerId);
    if (!entry || entry.instance.id !== instance.id) {
      throw new Error(`Instance ${instance.id} is not managed by this worker pool.`);
    }
    return entry;
  }
}

/** Startup output can echo configuration; mask anything that looks like a key or token. */
function redactTail(text: string): string {
  return text
    .replace(/0x[0-9a-fA-F]{64}/g, "0x<redacted-64-hex>")
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "<redacted-key>")
    .split(/\r?\n/)
    .slice(-30)
    .join("\n");
}
