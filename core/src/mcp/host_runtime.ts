// host_runtime.ts
// Trusted composition for the transaction tools: propose_transaction, simulate_transaction, simulation_result,
// execution_status and execution_transactions. Each needs a HostContext that the model can never supply, so it comes
// from the process that spawns this MCP server (environment), never from tool arguments.
//
// Fails closed: without a host user and session these tools stay unconfigured and answer INTERNAL_ERROR, as before.
// The simulator forks are started lazily, on the first propose/simulate call, so the read-only tools start fast.
//
//   MCP_HOST_USER_ID          required  the authenticated user (a signed-in wallet's lowercase address)
//   MCP_HOST_SESSION_ID       required  the chat session
//   MCP_HOST_WALLET_ID        optional  wallet whose policy applies (default: the user id)
//   MCP_HOST_SOURCE           optional  origin of the request (default: USER)
//   MCP_HOST_ACCOUNT_ADDRESS  optional  the connected wallet; wins over any account the model passes
//   MCP_HOST_ACCOUNT_TYPE     optional  eoa | simple | kernel (default: eoa)
//   MCP_POLICY_FILE           optional  user configurables (default: config/user-configurables.json)
//   MCP_PHONE_BOOK_FILE       optional  phone book (default: config/phone-book.json)
//
// Development stand-ins, the same as `npm run orchestrate` (see docs/orchestrator.md, Status):
//   resolver  passes the intent through: steps must hold real 0x addresses and wei values
//   access    allows every step
// approve/sign/send are never reachable here: these tools only call prepare(), which stops at the handoff.

import { ConfigError, loadConfig, setConfig, type AppConfig } from "../config/env.js";
import { closeDatabase, getDb } from "../db/index.js";
import {
  createConfiguredExecutionVerifier,
  createExecutionService,
  type ExecutionService,
} from "../execution/index.js";
import { createLogger, setLogger, type Logger } from "../logger/logger.js";
import { createPolicyEngineAdapter } from "../orchestrator/adapters/policy-engine.adapter.js";
import { createOrchestrator, type HostContext, type OrchestratorRun, type UnresolvedExecutionIntent } from "../orchestrator/index.js";
import { loadPolicyConfiguration } from "../policy/index.js";
import { executionTicketStore } from "../repositories/execution-tickets/index.js";
import { getSimulationResult, listSimulationResultsForUser } from "../repositories/orchestrator-runs/index.js";
import {
  ExecutionAccountSchema,
  ForkSessionPool,
  parseExecutionIntent,
  startSessionRuntime,
  type ExecutionAccount,
} from "../simulator/index.js";
import { configureExecutionStatusRuntime } from "./mcp_tools/execution_status.js";
import { configureExecutionTransactionsRuntime } from "./mcp_tools/execution_transactions.js";
import { configureProposeTransactionRuntime, createProposeTransactionRuntime } from "./mcp_tools/propose_transaction.js";
import { configureSimulateTransactionRuntime, createSimulateTransactionRuntime } from "./mcp_tools/simulate_transaction.js";
import { configureSimulationResultRuntime } from "./mcp_tools/simulation_result.js";
import { ToolError } from "./utils/errors.js";
import { assertPinnedToolchain } from "../contracts/compile.js";
import { createContractProbe } from "../contracts/probes.js";
import { setIntentProbe } from "../simulator/index.js";
import { configureContractToolRuntime, createContractToolRuntime } from "./mcp_tools/build_contract.js";

export const TRANSACTION_TOOLS = [
  "propose_transaction",
  "simulate_transaction",
  "simulation_result",
  "execution_status",
  "execution_transactions",
] as const;

export interface HostIdentity {
  readonly context: HostContext;
  readonly account?: ExecutionAccount;
}

/** Reads the trusted identity from the environment. Returns a reason instead when it is missing or malformed. */
export function readHostIdentity(env: NodeJS.ProcessEnv = process.env): HostIdentity | { readonly missing: string } {
  const value = (name: string): string | undefined => {
    const raw = env[name]?.trim();
    return raw ? raw : undefined;
  };
  const userId = value("MCP_HOST_USER_ID");
  const sessionId = value("MCP_HOST_SESSION_ID");
  if (!userId || !sessionId) return { missing: "MCP_HOST_USER_ID and MCP_HOST_SESSION_ID are not set" };
  if (userId.length > 1024 || sessionId.length > 1024) return { missing: "MCP_HOST_USER_ID or MCP_HOST_SESSION_ID is too long" };

  const context: HostContext = Object.freeze({
    userId,
    sessionId,
    walletId: value("MCP_HOST_WALLET_ID") ?? userId,
    source: value("MCP_HOST_SOURCE") ?? "USER",
  });
  const address = value("MCP_HOST_ACCOUNT_ADDRESS");
  if (!address) return { context };
  const account = ExecutionAccountSchema.safeParse({ type: value("MCP_HOST_ACCOUNT_TYPE") ?? "eoa", address });
  if (!account.success) return { missing: "MCP_HOST_ACCOUNT_ADDRESS or MCP_HOST_ACCOUNT_TYPE is invalid" };
  return { context, account: account.data };
}

export interface HostRuntime {
  readonly enabled: boolean;
  /** Why the transaction tools stay unconfigured; set when enabled is false. */
  readonly reason?: string;
  /** Stops simulator forks and closes the app database. Idempotent. */
  close(): Promise<void>;
}

export interface HostRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Override for tests; production builds the orchestrator from config on first use. */
  readonly prepare?: (intent: UnresolvedExecutionIntent, context: HostContext) => Promise<OrchestratorRun>;
  /** Override for tests; production uses the SQLite store and the configured chain verifier. */
  readonly execution?: ExecutionService;
}

/** Configures every transaction tool, or none. Never throws for missing identity: the tools then fail closed. */
export function configureHostRuntimes(options: HostRuntimeOptions = {}): HostRuntime {
  const env = options.env ?? process.env;
  const identity = readHostIdentity(env);
  if ("missing" in identity) {
    return { enabled: false, reason: identity.missing, close: async () => undefined };
  }

  let config: AppConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    // Keep the read-only tools running; the transaction tools then fail closed.
    const detail = error instanceof ConfigError ? error.message : "configuration could not be loaded";
    return { enabled: false, reason: `invalid configuration: ${detail}`, close: async () => undefined };
  }
  setConfig(config);
  // stdout carries the MCP protocol: every log line goes to stderr.
  const logger = createLogger(config.log, { service: "mcp", fd: 2 });
  setLogger(logger);

  const execution = options.execution ?? createExecutionService({
    store: executionTicketStore,
    verifier: createConfiguredExecutionVerifier(config.execution),
    logger,
  });

  const lazy = options.prepare ? undefined : lazyOrchestrator(config, logger, env);
  const prepare = options.prepare ?? lazy!.prepare;
  const orchestrator = { prepare };
  const getContext = () => identity.context;
  const getAccount = () => identity.account;

  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator,
    getContext,
    getAccount,
    ticketTtlMs: config.execution.ticketTtlMs,
    execution,
  }));
  configureSimulateTransactionRuntime(createSimulateTransactionRuntime({ orchestrator, getContext, getAccount }));
  configureSimulationResultRuntime({
    getContext,
    get: (id) => getSimulationResult(id),
    list: (userId, limit) => listSimulationResultsForUser(userId, limit),
    hasTicket: (id, context) => execution.getTicket(id, context).ok,
  });
  configureExecutionStatusRuntime({ service: execution, getContext });
  // Smart contracts: fail closed on toolchain drift; the simulator checks deployed contracts against the request.
  assertPinnedToolchain();
  setIntentProbe(createContractProbe());
  configureContractToolRuntime(createContractToolRuntime({
    getOwner: () => (identity.account?.address as `0x${string}` | undefined),
    getHost: () => ({ userId: identity.context.userId, sessionId: identity.context.sessionId }),
  }, env));
  configureExecutionTransactionsRuntime({ service: execution, getContext });

  let closed = false;
  return {
    enabled: true,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await lazy?.close();
      } finally {
        closeDatabase();
      }
    },
  };
}

/** Builds the orchestrator and its simulator fork pool on the first call, once. */
function lazyOrchestrator(config: AppConfig, logger: Logger, env: NodeJS.ProcessEnv) {
  let built: { prepare: (intent: UnresolvedExecutionIntent, context: HostContext) => Promise<OrchestratorRun>; sessions: ForkSessionPool } | undefined;

  const build = () => {
    const { forkUrl, chainId } = config.simulator;
    if (!config.simulator.enabled || forkUrl === undefined || chainId === undefined) {
      throw new ToolError("INTERNAL_ERROR", "Transaction checks are not available on this server.", {
        cause: new Error("SIMULATOR_ENABLED, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID must be set"),
      });
    }
    let policy;
    try {
      policy = loadPolicyConfiguration({
        userConfigurables: env["MCP_POLICY_FILE"]?.trim() || "config/user-configurables.json",
        phoneBook: env["MCP_PHONE_BOOK_FILE"]?.trim() || "config/phone-book.json",
      });
    } catch (cause) {
      throw new ToolError("INTERNAL_ERROR", "Transaction checks are not available on this server.", { cause });
    }

    getDb(); // open (and migrate) the app database before the first run is stored
    const log = logger.child({ module: "mcp.simulator" });
    const sessions = new ForkSessionPool(
      () => startSessionRuntime({ ...config.simulator, forkUrl, chainId }),
      {
        maxSessions: config.simulator.maxSessions,
        acquireTimeoutMs: config.simulator.sessionWaitMs,
        stepTimeoutMs: config.simulator.timeoutMs,
        sessionTimeoutMs: config.simulator.sessionTimeoutMs,
        maxStartFailures: Math.max(1, config.simulator.maxRestarts),
        startFailureWindowMs: config.simulator.restartWindowMs,
        // Codes and local pids only, never URLs, intents or chain data.
        onEvent: (event) => {
          const { type, ...fields } = event;
          log.debug({ event: type, ...fields }, "simulation session event");
        },
      },
    );
    // Session forks are child processes: kill them if this server exits without close().
    process.once("exit", () => {
      for (const pid of sessions.pids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });

    const refuse = (what: string) => async () => {
      throw new Error(`${what} is not available to MCP tools; they only call prepare()`);
    };
    const orchestrator = createOrchestrator({
      resolver: { materializeExecutionIntent: async (intent) => parseExecutionIntent(intent) },
      accessLayer: { checkStep: async () => ({ allowed: true }) },
      policyEngine: createPolicyEngineAdapter({
        ...policy,
        // Raw policy reasons can hold private phone-book notes: codes only, host side.
        onDecision: ({ stage, stepIndex, result }) => {
          if (!result.success) log.info({ stage, stepIndex }, "policy denied a step");
        },
      }),
      simulator: sessions,
      approvalManager: { requestApproval: refuse("approval") },
      walletExecutionAdapter: { execute: refuse("wallet execution") },
      logger,
    });
    return { prepare: (intent: UnresolvedExecutionIntent, context: HostContext) => orchestrator.prepare(intent, context), sessions };
  };

  return {
    prepare: (intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> => {
      built ??= build();
      return built.prepare(intent, context);
    },
    close: async () => {
      await built?.sessions.close();
    },
  };
}
