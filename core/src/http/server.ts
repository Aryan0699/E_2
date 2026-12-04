import { StepWatcher } from '../execution/step-watcher.js';
import { firewallDebug, focusedConsoleEnabled, installFocusedConsole } from '../logger/debug-console.js';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http } from 'viem';
import { Auth } from '../auth.js';
import type { ChatAgentRuntime, CreateChatAgentRuntime, ReferenceGate } from '../chat/agent-runtime.js';
import { AttachmentStore } from '../chat/attachment-store.js';
import { createReferenceGate } from '../chat/reference-gate.js';
import { ChatService } from '../chat/chat.service.js';
import { dbTitleStore } from '../chat/titles.js';
import { createRehydrator } from '../chat/rehydrate.js';
import { chatTrace } from '../chat/chat-trace.js';
import { agentTelemetry } from '../chat/agent-telemetry.js';
import { createTurnEventSink } from '../chat/turn-events.js';
import { assertChatOwner, createChatSession, listChatSessions, recoverInterruptedRuns } from '../chat/chat-sessions.js';
import { initDatabase, queryOne } from '../db/index.js';
import type { Logger } from '../logger/logger.js';
import { ConfigError, loadConfig, setConfig, type AppConfig } from '../config/env.js';
import { createFirewallContainer } from '../container.js';
import { closeDatabase } from '../db/index.js';
import { createConfiguredExecutionVerifier, createExecutionService, createInProcessExecutionEvents } from '../execution/index.js';
import { ticketHasBlockedRecipient } from '../execution/blocked-recipient.js';
import { isContactBlocked } from '../phonebook/database.js';
import { isTerminal } from '../domain/execution-ticket.js';
import { executionTicketStore } from '../repositories/execution-tickets/index.js';
import { createLogger, setLogger } from '../logger/logger.js';
import { userPolicyStore } from '../repositories/user-policy.repository.js';
import { acrossWalletPolicyStore } from '../repositories/across-wallet-policy.repository.js';
import { DbSessionStore, DbUserStore } from '../users/database.js';
import { createApp } from './app.js';
import { RunRegistry } from './services/cancel_prompt.registry.js';
import { UploadStore } from './services/upload-store.js';
import { chatHandlers } from './ws/handlers/chat.handlers.js';
import { createTicketHandlers } from './ws/handlers/ticket.handlers.js';
import { createStatsHandlers } from './ws/handlers/stats.handlers.js';
import { transactionVisualizationRepository } from '../repositories/transaction-visualization.repository.js';
import { createPolicyService } from './services/policy.service.js';
import { attachWebSocket } from './ws/ws-server.js';
import { SessionSockets } from './ws/session-sockets.js';
import {
  AutopayCrypto,
  AutopayExecutor,
  AutopayKeystore,
  AutopayService,
  VaultChain,
  autopayExpectedTransaction,
  autopayRepository,
  createMasterKeyProvider,
  withAutopayAccount,
} from '../autopay/index.js';
import { apiKeyStoreFromConfig } from '../secrets/api-keys.js';
import { createFreeTier, dailyTokenAllowance } from '../secrets/free-tier.js';

/** If graceful shutdown hangs (stuck worker, open sockets), exit anyway. */
const SHUTDOWN_TIMEOUT_MS = 15_000;

/** HTTP-only settings that are optional in env.ts but required to run this server. */
function requireServerConfig(config: AppConfig) {
  const missing: string[] = [];
  if (config.http.allowedOrigins.length === 0) missing.push('HTTP_ALLOWED_ORIGINS');
  if (!config.auth.siweDomain) missing.push('AUTH_SIWE_DOMAIN');
  if (!config.auth.chainIds?.length) missing.push('AUTH_CHAIN_IDS');
  if (!config.auth.rpcUrl) missing.push('AUTH_RPC_URL');
  if (missing.length > 0) throw new ConfigError(missing.map((name) => `${name}: is required to run the HTTP server`));
  return {
    siweDomain: config.auth.siweDomain!,
    chainIds: config.auth.chainIds!,
    rpcUrl: config.auth.rpcUrl!,
  };
}

/**
 * Loads the agent runtime named by CHAT_AGENT_MODULE. A dynamic import keeps agent code out
 * of core's static import graph and build; the shape is checked here because the import is untyped.
 */
async function loadChatRuntime(modulePath: string, logger: Logger, references: ReferenceGate, execution: NonNullable<import('../chat/agent-runtime.js').ChatAgentRuntimeDeps['execution']>, runTimeoutMs: number, events: NonNullable<import('../chat/agent-runtime.js').ChatAgentRuntimeDeps['events']>, credentials: NonNullable<import('../chat/agent-runtime.js').ChatAgentRuntimeDeps['credentials']>): Promise<ChatAgentRuntime> {
  const mod = (await import(pathToFileURL(modulePath).href)) as { createChatAgentRuntime?: unknown };
  if (typeof mod.createChatAgentRuntime !== 'function') {
    throw new Error(`CHAT_AGENT_MODULE ${modulePath} does not export a createChatAgentRuntime function`);
  }
  return (mod.createChatAgentRuntime as CreateChatAgentRuntime)({ logger: logger.child({ module: 'agent' }), references, execution, runTimeoutMs, events, credentials });
}

/**
 * Password lockout, from env (defaults: 3 wrong passwords -> locked 15 minutes):
 *   AUTH_MAX_FAILED_LOGINS  wrong passwords in a row before the username is locked
 *   AUTH_LOCKOUT_MINUTES    how long it stays locked
 */
function loginLimits() {
  const positiveInt = (name: string, fallback: number): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) throw new ConfigError([`${name}: must be a positive whole number`]);
    return value;
  };
  return {
    maxFailedLogins: positiveInt('AUTH_MAX_FAILED_LOGINS', 3),
    lockoutMs: positiveInt('AUTH_LOCKOUT_MINUTES', 15) * 60_000,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  setConfig(config);
  const logger = createLogger(config.log, { service: 'http' });
  setLogger(logger);
  const { siweDomain, chainIds, rpcUrl } = requireServerConfig(config);

  // The app DB is owned by this process: opened here (applying migrations), closed last at
  // shutdown. The in-process agent shares this one connection and never closes it.
  initDatabase();
  const recovered = recoverInterruptedRuns();
  if (recovered > 0) logger.warn({ recovered }, 'marked chat runs cut off by the last shutdown as failed');

  // Built once and shared: they hold a DB connection, a Python process and in-memory sessions.
  const container = createFirewallContainer(config, logger);
  const auth = new Auth({
    domain: siweDomain,
    chainIds,
    client: createPublicClient({ transport: http(rpcUrl) }),
    sessionTtlMs: config.auth.sessionTtlMs,
    users: new DbUserStore(),
    sessions: new DbSessionStore(),
    ...loginLimits(),
  });
  const sockets = new SessionSockets();
  const uploads = new UploadStore();
  const policy = createPolicyService(userPolicyStore, acrossWalletPolicyStore);
  // One shared instance: the stop routes and (later) the chat handler that starts runs must use the same one.
  const runs = new RunRegistry();
  // The gate reads saved placeholders from the vault and masks known tool output values.
  // Only requests the user explicitly sent with the Autopay option are paid from their own AutopayVault, and only when
  // the soft policy and the vault contract itself (eth_call) allow it; ordinary requests keep the connected wallet.
  const vaultChain = new VaultChain({ rpcUrls: config.execution.rpcUrls, rpcTimeoutMs: config.execution.rpcTimeoutMs });
  const autopayEligibility = { chain: vaultChain, repository: autopayRepository, logger };
  const references = withAutopayAccount(createReferenceGate({
    vault: container.vault,
  }), { repository: autopayRepository, enabled: config.autopay.enabled, eligibility: autopayEligibility });

  initDatabase({ vault: container.vault });
  const attachments = new AttachmentStore({
    directory: path.join(path.dirname(config.appDb.path), 'attachments'),
  });
  void attachments.flushPendingDeletes().catch((err) => logger.warn({ err }, 'attachment cleanup sweep failed'));
  const executionEvents = createInProcessExecutionEvents();
  let stepWatcher: StepWatcher | undefined;
  const executionService = createExecutionService({
    hasBlockedRecipient: (ticket) => ticketHasBlockedRecipient(ticket, (userId, address) => isContactBlocked(userId, '*', address)),
    mayRequestWallet: (ticket) => {
      const row = queryOne<{ status: string }>(`SELECT json_extract(r.workflow_json, '$.status') AS status FROM transaction_attempts a
        JOIN agent_runs r ON r.id = a.root_run_id WHERE a.simulation_id = ? AND a.user_id = ? AND a.status = 'published'`, [ticket.id, ticket.userId]);
      return !row || row.status === 'running' || row.status === 'awaiting_execution';
    },
    onStepSubmitted: (ref) => stepWatcher?.track(ref),
    store: executionTicketStore,
    // Autopay tickets are checked as "vault → recipient" and sent as "executor → vault.executeAutopay(...)".
    verifier: createConfiguredExecutionVerifier(config.execution, autopayExpectedTransaction(
      (chainId, address) => autopayRepository.activeVaultByAddress(chainId, address),
    )),
    events: executionEvents,
    logger,
  });
  stepWatcher = new StepWatcher({ service: executionService, store: executionTicketStore, logger });
  stepWatcher.start();
  const execution = { service: executionService, events: executionEvents };

  // Starts the agent (and its MCP tool server child) before accepting connections.
  // Background workflow stages report through the same recorder as live turns (trace, telemetry, ticket titles).
  const turnEvents = createTurnEventSink({ trace: chatTrace, telemetry: agentTelemetry, titles: dbTitleStore,
    onError: (err, what) => logger.warn({ err }, `could not record background ${what}`) });
  // Per-user provider keys, sealed under their own keyring entry. Decrypted only for the request that uses them.
  const apiKeys = apiKeyStoreFromConfig(config);
  const modelCredential = (userId: string) => {
    try { return apiKeys.modelCredential(userId); }
    catch (err) { logger.warn({ userId, code: (err as { code?: string }).code }, 'user model key unavailable; using the server key'); return null; }
  };
  const freeTier = createFreeTier({
    dailyTokens: dailyTokenAllowance(),
    hasOwnModelKey: (userId) => apiKeys.status(userId).some((k) => k.kind === 'model' && k.configured),
  });
  const runtime = await loadChatRuntime(config.chat.agentModule, logger, references, execution, config.chat.runTimeoutMs, turnEvents, { model: modelCredential });
  // Stdout-independent marker of the architecture actually loaded (test harness checks it against its manifest).
  process.stderr.write(`[agent-runtime] loaded name=${runtime.name ?? 'unknown'} module=${config.chat.agentModule}\n`);
  let firewallReady = false;
  const chat = new ChatService({
    runtime,
    firewall: container.firewall,
    firewallReady: () => firewallReady,
    runs,
    vault: container.vault,
    attachments,
    sessions: { create: (userId) => createChatSession(userId), assertOwner: assertChatOwner, list: listChatSessions },
    logger,
    limits: config.chat,
    uploads,
    policy: userPolicyStore,
    trace: chatTrace,
    titles: dbTitleStore,
    telemetry: agentTelemetry,
    freeTier,
    modelCredential,
  });
  // Execution tickets: the service (review, claim, report a step, reject) and the event bus every change is
  // published on (pushed to clients over the WebSocket). Verification is frontend-driven via ticket.verify_step.
  const ticketListeners = new Map<string, () => void>();
  chatTrace.onTicket((ticketId, scope) => {
    if (ticketListeners.has(ticketId)) return;
    const stop = executionEvents.subscribe(ticketId, (update) => {
      if (update.ticket.userId !== scope.userId) return;
      chatTrace.append(scope.userId, scope.sessionId, scope.turnId, {
        kind: 'execution', label: `Transaction ${update.ticket.status.replaceAll('_', ' ')}`,
        status: update.ticket.status === 'succeeded' ? 'success' : isTerminal(update.ticket.status) ? 'failed' : 'running',
        ticketId, output: `Steps confirmed: ${update.ticket.executedSteps}/${update.ticket.stepCount}${update.ticket.reasonCode ? `; reason: ${update.ticket.reasonCode}` : ''}`,
      });
      if (isTerminal(update.ticket.status)) { stop(); ticketListeners.delete(ticketId); }
    });
    ticketListeners.set(ticketId, stop);
  });

  // Autopay: the keystore is the only place the (gas-only) executor key is decrypted, and it lives in this process only.
  let autopay: { service: AutopayService; executor: AutopayExecutor } | undefined;
  if (config.autopay.enabled) {
    const master = createMasterKeyProvider({
      backend: config.autopay.masterKeyBackend,
      keyringService: config.autopay.keyringService,
      file: config.autopay.masterKeyFile,
    });
    master.getKey().fill(0); // fail at startup, not on the first payment, if the credential store is unreachable
    const keystore = new AutopayKeystore({
      crypto: new AutopayCrypto(master),
      rpcUrls: config.execution.rpcUrls,
      rpcTimeoutMs: config.execution.rpcTimeoutMs,
    });
    autopay = {
      service: new AutopayService({
        keystore,
        repository: autopayRepository,
        chain: vaultChain,
        chainIds: chainIds.filter((id) => config.execution.rpcUrls[id] !== undefined),
      }),
      executor: new AutopayExecutor({
        service: execution.service,
        store: executionTicketStore,
        keystore,
        repository: autopayRepository,
        eligibility: autopayEligibility,
        pollIntervalMs: config.autopay.pollIntervalMs,
        stepTimeoutMs: config.autopay.stepTimeoutMs,
        logger,
      }),
    };
  }

  const app = createApp({
    auth,
    firewall: container.firewall,
    vault: container.vault,
    sockets,
    uploads,
    attachments,
    assertUploadChatOwner: assertChatOwner,
    cleanChatVault: (userId, sessionId) => container.vault.deleteChatMappings(userId, sessionId),
    rehydrateChat: (scope) => createRehydrator(container.vault, scope),
    policy,
    runs,
    logger,
    allowedOrigins: config.http.allowedOrigins,
    trustProxy: config.http.trustProxy,
    siweDomain,
    chainIds,
    execution: { service: execution.service },
    ...(autopay ? { autopay: autopay.service } : {}),
    apiKeys,
    freeTier,
    modelCredential,
  });
  const server = createServer(app);
  const ws = attachWebSocket(server, {
    auth,
    sockets,
    logger,
    allowedOrigins: config.http.allowedOrigins,
    maxPayload: config.firewall.maxMessageBytes,
    handlers: [
      ...chatHandlers(chat, config.chat, autopay ? { selectVault: (userId, chainId) => autopayRepository.liveVault(userId, chainId) } : undefined, executionService),
      ...createTicketHandlers({ service: execution.service, events: execution.events }),
      ...createStatsHandlers({ visualization: transactionVisualizationRepository, events: execution.events }),
    ],
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.http.port, config.http.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    // e.g. port already in use: release the agent, the vault DB and the app DB before exiting.
    await ws.close();
    await stepWatcher?.stop();
    await runtime.close();
    await container.close();
    closeDatabase();
    throw err;
  }
  logger.info({ host: config.http.host, port: config.http.port }, 'http server listening');
  autopay?.executor.start();

  // Loading the firewall model can take minutes. Listen first and report progress on
  // /health/ready, instead of leaving the port closed with no way to tell why.
  container.firewall
    .start()
    .then(() => {
      firewallReady = true;
      logger.info('firewall ready');
    })
    .catch((err: unknown) => logger.error({ err }, 'firewall failed to start; /health/ready will report not_ready'));

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      logger.warn({ signal }, 'second signal; exiting now');
      process.exit(1);
    }
    shuttingDown = true;
    autopay?.executor.stop();
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown timed out; exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    try {
      // First, before connections close: stop running prompts so agents and MCP tools wind down
      // (each run still reports its own end), and refuse new ones.
      const aborted = runs.abortAll('server shutting down');
      if (aborted > 0) logger.info({ aborted }, 'running prompts cancelled');
      await ws.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      await stepWatcher?.stop();
      await runtime.close(); // the agent and its MCP child; leaves the shared app DB open
      await container.close(); // stops the Python worker and the vault DB
      closeDatabase(); // last: nothing uses the app DB any more
      logger.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGINT', (signal) => void shutdown(signal));
  process.on('SIGTERM', (signal) => void shutdown(signal));
}

installFocusedConsole();
firewallDebug('console ready', undefined, { mode: process.env.CONSOLE_LOG_MODE, acceptedPlaceholderValuesVisible: true });
main().catch((err: unknown) => {
  const reason = err instanceof Error ? err.message : 'Backend startup failed';
  firewallDebug('startup failed', undefined, { reason });
  // Focused console mode suppresses console.error; stderr must still report the cause.
  if (focusedConsoleEnabled()) {
    const cause = err instanceof Error && err.cause instanceof Error ? `; cause: ${err.cause.message}` : '';
    process.stderr.write(`${reason}${cause}\n`);
  } else {
    console.error(err instanceof ConfigError ? err.message : err);
  }
  process.exit(1);
});
