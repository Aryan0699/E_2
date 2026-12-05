// host_runtime.ts
// Trusted composition for the transaction tools: propose_transaction, simulate_transaction, simulation_result,
// execution_status and execution_transactions. Each needs a HostContext that the model can never supply.
//
// Who the caller is, per tool call, in this order:
//   1. the signed-in chat user the agent host put in the request's `_meta` (host_context.ts): one server process
//      serves every chat user, so this is the normal case;
//   2. otherwise MCP_HOST_* from the environment: a single-user host such as the CLI;
//   3. otherwise the call fails closed (INTERNAL_ERROR). Never from tool arguments.
// The simulator forks are started lazily, on the first propose/simulate call, so the read-only tools start fast.
//
// Environment fallback (CLI only):
//   MCP_HOST_USER_ID          the authenticated user id
//   MCP_HOST_SESSION_ID       the chat session (needed with MCP_HOST_USER_ID)
//   MCP_HOST_WALLET_ID        optional  wallet whose policy applies (default: the user id)
//   MCP_HOST_SOURCE           optional  origin of the request (default: USER)
//   MCP_HOST_ACCOUNT_ADDRESS  optional  the connected wallet; wins over any account the model passes
//   MCP_HOST_ACCOUNT_TYPE     optional  eoa | simple | kernel (default: eoa)
//   MCP_HOST_CHAIN_ID         optional  the connected chain; wins over any chain the model passes
//   MCP_POLICY_FILE           optional  user configurables (default: config/user-configurables.json)
//   MCP_PHONE_BOOK_FILE       optional  phone book (default: config/phone-book.json)
//
// Development stand-ins, the same as `npm run orchestrate` (see docs/orchestrator.md, Status):
//   resolver  passes the intent through: steps must hold real 0x addresses and wei values
//   access    allows every step
// approve/sign/send are never reachable here: these tools only call prepare(), which stops at the handoff.

import { policyAddressFor, selectAutopayVault } from '../autopay/autopay.reference-gate.js';
import { autopayExpectedTransaction } from '../autopay/vault/vault.calls.js';
import { autopayRepository } from '../autopay/autopay.repository.js';
import { configureToBaseUnitsRuntime } from './mcp_tools/to_base_units.js';
import { getReferenceOrigin, recordReferenceOrigins } from '../repositories/reference-origins.repository.js';
import { configureSwapTokensRuntime } from './mcp_tools/swap_tokens.js';
import { parseEther } from "viem";
import { ConfigError, getConfig, loadConfig, setConfig, type AppConfig } from "../config/env.js";
import type { ChatScope, ReferenceGate } from "../chat/agent-runtime.js";
import { createReferenceGate } from "../chat/reference-gate.js";
import { createFirewallContainer, createVaultContainer, type FirewallContainer, type VaultContainer } from "../container.js";
import { closeDatabase, getDb } from "../db/index.js";
import {
  createConfiguredExecutionVerifier,
  createExecutionService,
  type ExecutionService,
} from "../execution/index.js";
import { createLogger, setLogger, type Logger } from "../logger/logger.js";
import { createPolicyEngineAdapter } from "../orchestrator/adapters/policy-engine.adapter.js";
import { createOrchestrator, type HostContext, type OrchestratorRun, type UnresolvedExecutionIntent } from "../orchestrator/index.js";
import { isContactBlocked, listBlockedContacts } from "../phonebook/database.js";
import { ticketHasBlockedRecipient } from '../execution/blocked-recipient.js';
import { acrossWalletPolicyStore } from "../repositories/across-wallet-policy.repository.js";
import { executionTicketStore } from "../repositories/execution-tickets/index.js";
import { getSimulationResult, listSimulationResultsForUser } from "../repositories/orchestrator-runs/index.js";
import { transactionSpendingRepository } from "../repositories/transaction-spending.repository.js";
import { userPolicyStore } from "../repositories/user-policy.repository.js";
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
import { configureSimulationResultRuntime } from "./mcp_tools/simulation_result.js";
import { configureReferenceCalculatorRuntime } from "./mcp_tools/reference_calculator.js";
import { configureResolveMcpRuntime, productionContactLookup } from "./mcp_tools/resolve.js";
import { configureExtractRuntime, firewallFailureLevel, logExtractFirewallEvent } from "./mcp_tools/extract.js";
import { ToolError } from "./utils/errors.js";
import { assertPinnedToolchain } from "../contracts/compile.js";
import { createContractProbe } from "../contracts/probes.js";
import { setIntentProbe } from "../simulator/index.js";
import { configureContractToolRuntime, createContractToolRuntime } from "./mcp_tools/build_contract.js";
import { createRehydrator } from "../chat/rehydrate.js";
import { currentCallHost } from "./host_context.js";
import { userModelCredential } from "./user-api-keys.js";
import { setModelCredentialResolver } from "../contracts/llm.js";
import { userRpcUrl } from '../secrets/rpc-endpoints.js';

export const TRANSACTION_TOOLS = [
  'swap_tokens',
  "propose_transaction",
  "simulate_transaction",
  "simulation_result",
  "execution_status",
  "execution_transactions",
] as const;

export interface HostIdentity {
  readonly context: HostContext;
  readonly account?: ExecutionAccount;
  readonly chainId?: number;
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
  const chainIdRaw = value("MCP_HOST_CHAIN_ID");
  const chainId = chainIdRaw === undefined ? undefined : Number(chainIdRaw);
  if (chainId !== undefined && (!Number.isSafeInteger(chainId) || chainId <= 0)) {
    return { missing: "MCP_HOST_CHAIN_ID is invalid" };
  }
  if (!address) return { context, ...(chainId !== undefined ? { chainId } : {}) };
  const account = ExecutionAccountSchema.safeParse({ type: value("MCP_HOST_ACCOUNT_TYPE") ?? "eoa", address });
  if (!account.success) return { missing: "MCP_HOST_ACCOUNT_ADDRESS or MCP_HOST_ACCOUNT_TYPE is invalid" };
  return { context, account: account.data, ...(chainId !== undefined ? { chainId } : {}) };
}

export interface HostRuntime {
  readonly enabled: boolean;
  /** Why the transaction tools stay unconfigured; set when enabled is false. */
  readonly reason?: string;
  /** Set when MCP_HOST_* gives a fallback identity (the CLI); chat calls bring their own. */
  readonly fallbackIdentity: boolean;
  /** Stops simulator forks and closes the app database. Idempotent. */
  close(): Promise<void>;
}

export interface HostRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Override for tests; production builds the orchestrator from config on first use. */
  readonly prepare?: (intent: UnresolvedExecutionIntent, context: HostContext) => Promise<OrchestratorRun>;
  /** Override for tests; production uses the SQLite store and the configured chain verifier. */
  readonly execution?: ExecutionService;
  /**
   * Start the Input Firewall worker in the background once config loads, so extract's first call does not
   * wait for Python (and a first-time model download). Off by default so tests never start Python.
   */
  readonly warmUpFirewall?: boolean;
}

/** The HostContext and account for one call: the call's signed-in user, else the environment's. */
export function resolveCallIdentity(fallback: HostIdentity | undefined): HostIdentity {
  const host = currentCallHost();
  if (host) {
    const walletId = host.walletAddress?.toLowerCase() ?? host.userId;
    const context: HostContext = Object.freeze({
      userId: host.userId, sessionId: host.chatSessionId, walletId, source: "USER",
      ...(host.turnId ? { turnId: host.turnId } : {}),
      ...(host.executionMode ? { executionMode: host.executionMode } : {}),
      ...(host.autopaySessionRef ? { autopaySessionRef: host.autopaySessionRef } : {}),
    });
    const account = host.walletAddress
      ? ExecutionAccountSchema.parse({ type: "eoa", address: host.walletAddress.toLowerCase() })
      : undefined;
    const chain = host.walletChainId !== undefined ? { chainId: host.walletChainId } : {};
    return account ? { context, account, ...chain } : { context, ...chain };
  }
  if (fallback) return fallback;
  throw new ToolError("INTERNAL_ERROR", "No signed-in user for this call.", {
    cause: new Error("no host in _meta and no MCP_HOST_* identity"),
  });
}

/**
 * Configures every transaction tool, or none. Never throws: with an invalid configuration the tools stay
 * unconfigured, and a call without a caller fails closed.
 */
export function configureHostRuntimes(options: HostRuntimeOptions = {}): HostRuntime {
  const env = options.env ?? process.env;
  const fromEnv = readHostIdentity(env);
  const fallback = "missing" in fromEnv ? undefined : fromEnv;
  // Contract tools' LLM calls use the calling user's own model key (Settings → API keys) when they saved one.
  setModelCredentialResolver(userModelCredential);

  // reference_calculator resolves its placeholders by calling the reference gate itself. The caller comes
  // per call from `_meta` (currentCallHost, read in the tool); MCP_HOST_* is only the fallback for direct
  // callers (MCP Inspector, mcp:check). Configured in every case, independent of the transaction tools.
  const calculatorGate = lazyCalculatorGate();
  let resolveVault: VaultContainer | undefined;
  configureResolveMcpRuntime({
    getIdentity: () => {
      const identity = resolveCallIdentity(fallback);
      if (!identity.account) throw new ToolError('INTERNAL_ERROR', 'A connected wallet is required for contact resolution.');
      return { userId: identity.context.userId, sessionId: identity.context.sessionId, walletAddress: identity.account.address };
    },
    getVault: () => {
      resolveVault ??= createVaultContainer(getConfig(), createLogger(getConfig().log, { service: 'mcp', fd: 2 }));
      return resolveVault.vault;
    },
    getContact: productionContactLookup,
    isBlocked: (userId, address) => isContactBlocked(userId, '*', address),
  });
  const hostScope: ChatScope | undefined = fallback
    ? { userId: fallback.context.userId, chatSessionId: fallback.context.sessionId }
    : undefined;
  configureReferenceCalculatorRuntime({
    gate: calculatorGate,
    saveNumberPlaceholder: calculatorGate.saveNumberPlaceholder,
    getHostScope: () => hostScope,
    recordOrigin: (scope, origin) => recordReferenceOrigins(scope, [origin]),
    getOrigin: getReferenceOrigin,
  });

  // extract sends its content to the Input Firewall (prompt-injection check, source 'EXTERNAL').
  // The firewall worker is built on the first extract call; the caller comes per call, like the tools below.
  const extractFirewall = lazyExtractFirewall();
  configureExtractRuntime({
    getFirewall: extractFirewall.get,
    getScope: () => {
      const { userId, sessionId } = resolveCallIdentity(fallback).context;
      return { userId, sessionId };
    },
  });

  let config: AppConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    // Keep the read-only tools running; the transaction tools then fail closed.
    const detail = error instanceof ConfigError ? error.message : "configuration could not be loaded";
    return {
      enabled: false,
      reason: `invalid configuration: ${detail}`,
      fallbackIdentity: false,
      close: async () => {
        try {
          await extractFirewall.close();
        } finally {
          calculatorGate.close();
          resolveVault?.close();
        }
      },
    };
  }
  setConfig(config);
  // stdout carries the MCP protocol: every log line goes to stderr.
  const logger = createLogger(config.log, { service: "mcp", fd: 2 });
  setLogger(logger);
  // Not awaited: the server starts at once; extract's first run() waits on this same start if needed.
  if (options.warmUpFirewall) void extractFirewall.warmUp();

  const execution = options.execution ?? createExecutionService({
    hasBlockedRecipient: (ticket) => ticketHasBlockedRecipient(ticket, (userId, address) => isContactBlocked(userId, '*', address)),
    store: executionTicketStore,
    verifier: createConfiguredExecutionVerifier(config.execution, autopayExpectedTransaction(
      (chainId, address) => autopayRepository.activeVaultByAddress(chainId, address),
    )),
    logger,
  });

  const lazy = options.prepare ? undefined : lazyOrchestrator(config, logger);
  const prepare = options.prepare ?? lazy!.prepare;
  const orchestrator = { prepare };
  const getContext = () => resolveCallIdentity(fallback).context;
  const getAccount = (chainId?: number) => {
    const identity = resolveCallIdentity(fallback);
    const host = currentCallHost();
    if (host?.executionMode !== 'autopay') return identity.account;
    const scope: ChatScope = {
      userId: host.userId, chatSessionId: host.chatSessionId, executionMode: 'autopay',
      ...(host.autopaySessionRef ? { autopaySessionRef: host.autopaySessionRef } : {}),
    };
    // The vault (user-owned contract) is the paying account. The core reference gate already checked eligibility.
    const vault = selectAutopayVault(scope, chainId ?? identity.chainId, { repository: autopayRepository, enabled: config.autopay.enabled });
    if (!vault?.vaultAddress) throw new ToolError('AUTOPAY_NOT_SET_UP', 'Autopay is not set up, is paused, or is for another network.');
    return ExecutionAccountSchema.parse({ type: 'eoa', address: vault.vaultAddress });
  };
  const getChainId = () => resolveCallIdentity(fallback).chainId;
  configureSwapTokensRuntime({ getAccount, getChainId, getRpcUrl: (chainId) => userRpcUrl(chainId, config.execution.rpcUrls[chainId], getContext().userId) });
  configureToBaseUnitsRuntime({ gate: calculatorGate, saveNumberPlaceholder: calculatorGate.saveNumberPlaceholder,
    getScope: () => hostScope, getChainId, getRpcUrl: (chainId) => userRpcUrl(chainId, config.execution.rpcUrls[chainId], getContext().userId),
    getOrigin: getReferenceOrigin, recordOrigin: (scope, origin) => recordReferenceOrigins(scope, [origin]),
  });

  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator,
    getContext,
    getAccount,
    getChainId,
    ticketTtlMs: config.execution.ticketTtlMs,
    execution,
  }));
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
    getOwner: () => (resolveCallIdentity(fallback).account?.address as `0x${string}` | undefined),
    // The contract pipeline reads the user's request with real values from this chat's vault: the words exactly as
    // typed, not the vault's lowercased copy. With CONTRACT_LLM_REDACTION=on the pipeline then swaps names for
    // stand-ins and addresses for dummy addresses itself (contracts/surrogates.ts), using knownValues below.
    rehydrate: (userId, chatSessionId) => {
      resolveVault ??= createVaultContainer(getConfig(), createLogger(getConfig().log, { service: 'mcp', fd: 2 }));
      return createRehydrator(resolveVault.vault, { userId, chatSessionId }, { typedWords: true });
    },
    knownValues: (userId, chatSessionId) => {
      resolveVault ??= createVaultContainer(getConfig(), createLogger(getConfig().log, { service: 'mcp', fd: 2 }));
      const values: Record<string, string> = {};
      for (const row of resolveVault.vault.listMappings({ userId, sessionId: chatSessionId, limit: 10_000 })) {
        values[row.placeholder_name] = row.display_value || row.placeholder_value;
      }
      return values;
    },
    getHost: () => {
      const { userId, sessionId } = resolveCallIdentity(fallback).context;
      return { userId, sessionId };
    },
  }, env));
  configureExecutionTransactionsRuntime({ service: execution, getContext });

  let closed = false;
  return {
    enabled: true,
    fallbackIdentity: fallback !== undefined,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await lazy?.close();
      } finally {
        try {
          await extractFirewall.close();
        } finally {
          try {
            calculatorGate.close();
            resolveVault?.close();
          } finally {
            closeDatabase();
          }
        }
      }
    },
  };
}

/**
 * The reference gate reference_calculator calls for its placeholders: the same gate the web chat server
 * builds (core/src/http/server.ts), over the firewall vault. Built on the first placeholder lookup, so
 * servers that never use it start fast and other tools never depend on it. The vault opens writable:
 * reserveNumberName advances the vault's
 * number counter so calculator results are named <Placeholder_NumberN> without colliding with the firewall's.
 */
function lazyCalculatorGate(): Pick<ReferenceGate, "resolveArgs"> & {
  saveNumberPlaceholder(scope: ChatScope, value: string): string;
  close(): void;
} {
  let built: { container: VaultContainer; gate: ReferenceGate } | undefined;
  const build = () => {
    const config = getConfig();
    // stdout carries the MCP protocol: vault logs go to stderr.
    const logger = createLogger(config.log, { service: "mcp", fd: 2 });
    const container = createVaultContainer(config, logger);
    const gate = createReferenceGate({
      vault: container.vault,
    });
    return { container, gate };
  };
  return {
    resolveArgs: async (args, scope) => {
      built ??= build(); // a failure here surfaces as REFERENCE_LOOKUP_FAILED in the calculator
      return built.gate.resolveArgs(args, scope);
    },
    saveNumberPlaceholder: (scope, value) => {
      built ??= build(); // a failure here surfaces as INTERNAL_ERROR ("Could not save the calculation result.")
      // Chat calculations come from the user's turn: the USER source, the same one the firewall uses for the chat.
      return built.container.vault.saveNumberPlaceholder(
        { userId: scope.userId, sessionId: scope.chatSessionId, source: "USER" },
        value,
      );
    },
    close: () => {
      built?.container.close();
      built = undefined;
    },
  };
}

/**
 * The Input Firewall extract sends its content to: the same firewall container the web chat server builds
 * (vault + Python worker). Built on the first extract call, so servers that never extract start fast and
 * other tools never depend on Python. A build failure surfaces in extract's scan hook, which logs it.
 */
function lazyExtractFirewall(): {
  get: () => FirewallContainer["firewall"];
  warmUp(): Promise<void>;
  close(): Promise<void>;
} {
  let built: FirewallContainer | undefined;
  const get = () => {
    // stdout carries the MCP protocol: firewall logs go to stderr.
    built ??= createFirewallContainer(getConfig(), createLogger(getConfig().log, { service: "mcp", fd: 2 }));
    return built.firewall;
  };
  return {
    get,
    /** Starts the worker ahead of the first extract call. Never throws: a failure is logged and retried on use. */
    warmUp: async () => {
      try {
        await get().start();
        logExtractFirewallEvent("info", "firewall_warmup_ready");
      } catch (error) {
        // extract retries the start on its first call
        logExtractFirewallEvent(firewallFailureLevel(error), "firewall_warmup_failed", { error });
      }
    },
    close: async () => {
      const current = built;
      built = undefined;
      await current?.close();
    },
  };
}

/** Builds the orchestrator and its simulator fork pool on the first call, once. */
function lazyOrchestrator(config: AppConfig, logger: Logger) {
  let built: { prepare: (intent: UnresolvedExecutionIntent, context: HostContext) => Promise<OrchestratorRun>; sessions: ForkSessionPool } | undefined;

  const build = () => {
    const { forkUrl, chainId } = config.simulator;
    if (!config.simulator.enabled || forkUrl === undefined || chainId === undefined) {
      throw new ToolError("INTERNAL_ERROR", "Transaction checks are not available on this server.", {
        cause: new Error("SIMULATOR_ENABLED, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID must be set"),
      });
    }
    getDb(); // open (and migrate) the app database before the first run is stored
    const log = logger.child({ module: "mcp.simulator" });
    const sessions = new ForkSessionPool(
      () => startSessionRuntime({ ...config.simulator, forkUrl: userRpcUrl(chainId, forkUrl)!, chainId }),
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
    const normalizeSteps = (intent: UnresolvedExecutionIntent): unknown => {
      const steps = Array.isArray(intent.steps) ? intent.steps : [];
      return {
        ...intent,
        steps: steps.map((step: any) => ({
          ...step,
          value:
            typeof step?.value === "string" && step.value.includes(".")
              ? (() => {
                  try {
                    return parseEther(step.value).toString();
                  } catch {
                    return step.value;
                  }
                })()
              : step?.value,
        })),
      };
    };
    const orchestrator = createOrchestrator({
      resolver: { materializeExecutionIntent: async (intent) => parseExecutionIntent(normalizeSteps(intent)) },
      accessLayer: { checkStep: async () => ({ allowed: true }) },
      policyEngine: createPolicyEngineAdapter({
        // An Autopay vault account is checked against its OWNER's policy and blocked list (the user's own wallet).
        getUserPolicy: (userId, address) => userPolicyStore.get(userId, policyAddressFor(autopayRepository, userId, address)),
        getAcrossWalletLimits: acrossWalletPolicyStore.get,
        getPhoneBook: (userId, walletId) => ({
          version: '1',
          blocked: listBlockedContacts(userId, policyAddressFor(autopayRepository, userId, walletId)).map((entry) => ({
            address: entry.blockedAddress, reason: entry.name || 'Blocked address',
          })),
        }),
        history: transactionSpendingRepository,
        onNotEvaluated: (record) => log.info(record, 'policy check not_evaluated'),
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
