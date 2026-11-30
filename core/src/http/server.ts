import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http } from 'viem';
import { Auth } from '../auth.js';
import type { ChatAgentRuntime, CreateChatAgentRuntime, ReferenceGate } from '../chat/agent-runtime.js';
import { createReferenceGate } from '../chat/reference-gate.js';
import { ChatService } from '../chat/chat.service.js';
import { assertChatOwner, createChatSession, listChatSessions, recoverInterruptedRuns } from '../chat/chat-sessions.js';
import { initDatabase } from '../db/index.js';
import type { Logger } from '../logger/logger.js';
import { ConfigError, loadConfig, setConfig, type AppConfig } from '../config/env.js';
import { createFirewallContainer } from '../container.js';
import { closeDatabase, getDb, query, queryOne } from '../db/index.js';
import { createConfiguredExecutionVerifier, createExecutionRuntime } from '../execution/index.js';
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
import { createPolicyService } from './services/policy.service.js';
import { attachWebSocket } from './ws/ws-server.js';
import {
  AutopayArming,
  AutopayCrypto,
  AutopayExecutor,
  AutopayKeystore,
  AutopayService,
  autopayRepository,
  createMasterKeyProvider,
  withAutopayAccount,
} from '../autopay/index.js';
import { SessionSockets } from './ws/session-sockets.js';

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
async function loadChatRuntime(modulePath: string, logger: Logger, references: ReferenceGate): Promise<ChatAgentRuntime> {
  const mod = (await import(pathToFileURL(modulePath).href)) as { createChatAgentRuntime?: unknown };
  if (typeof mod.createChatAgentRuntime !== 'function') {
    throw new Error(`CHAT_AGENT_MODULE ${modulePath} does not export a createChatAgentRuntime function`);
  }
  return (mod.createChatAgentRuntime as CreateChatAgentRuntime)({ logger: logger.child({ module: 'agent' }), references });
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
  // reference_calculator results (<Placeholder_NumberN> in calculator_references) resolve straight from app.db.
  const references = createReferenceGate({
    vault: container.vault,
    calcResults: {
      find: ({ userId, chatSessionId }, name) => {
        const row = queryOne<{ value: number }>(
          'SELECT value FROM calculator_references WHERE name = ? AND user_id = ? AND session_id = ?',
          [name, userId, chatSessionId],
        );
        return row ? Number(row.value) : undefined;
      },
    },
  });

  // Starts the agent (and its MCP tool server child) before accepting connections.
  const runtime = await loadChatRuntime(config.chat.agentModule, logger, references);
  let firewallReady = false;
  const chat = new ChatService({
    runtime,
    firewall: container.firewall,
    firewallReady: () => firewallReady,
    runs,
    vault: container.vault,
    calcResults: {
      listCalcResults: ({ userId, chatSessionId }) =>
        query<{ name: string; value: number }>(
          'SELECT name, value FROM calculator_references WHERE user_id = ? AND session_id = ?',
          [userId, chatSessionId],
        ),
    },
    sessions: { create: (userId) => createChatSession(userId), assertOwner: assertChatOwner, list: listChatSessions },
    logger,
    limits: config.chat,
    policy: userPolicyStore,
  });
  // Execution tickets: the service (review, approve, report a step, reject), the event bus every change is published
  // on (pushed to clients over the WebSocket), and the watcher that verifies sent steps on chain in the background.
  getDb(); // open (and migrate) the app database before the watcher resumes pending steps
  const execution = createExecutionRuntime({
    store: executionTicketStore,
    verifier: createConfiguredExecutionVerifier(config.execution),
  });

  // Autopay: the keystore is the only place an autopay key is decrypted, and it lives in this process only.
  const users = new DbUserStore();
  let autopay: { service: AutopayService; executor: AutopayExecutor; arming: AutopayArming } | undefined;
  if (config.autopay.enabled) {
    const master = createMasterKeyProvider({
      backend: config.autopay.masterKeyBackend,
      keyringService: config.autopay.keyringService,
      file: config.autopay.masterKeyFile,
    });
    master.getKey().fill(0); // fail at startup, not on the first payment, if the credential store is unreachable
    const arming = new AutopayArming({ repository: autopayRepository, ttlMs: config.autopay.armTtlMs });
    const keystore = new AutopayKeystore({
      crypto: new AutopayCrypto(master),
      repository: autopayRepository,
      rpcUrls: config.execution.rpcUrls,
      rpcTimeoutMs: config.execution.rpcTimeoutMs,
    });
    autopay = {
      arming,
      service: new AutopayService({
        keystore,
        arming,
        repository: autopayRepository,
        limits: {
          chainIds: chainIds.filter((id) => config.execution.rpcUrls[id] !== undefined),
          maxSessionMs: config.autopay.maxSessionMs,
          maxBudgetWei: config.autopay.maxBudgetWei,
          maxTxWei: config.autopay.maxTxWei,
          revealsPerHour: config.autopay.revealsPerHour,
          maxPassphraseFailures: config.autopay.maxPassphraseFailures,
          passphraseLockMs: config.autopay.passphraseLockMs,
        },
        listWallets: (userId) => users.listWallets(userId),
      }),
      executor: new AutopayExecutor({
        service: execution.service,
        store: executionTicketStore,
        events: execution.events,
        keystore,
        arming,
        repository: autopayRepository,
        gasReserveWei: config.autopay.gasReserveWei,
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
    policy,
    runs,
    logger,
    allowedOrigins: config.http.allowedOrigins,
    trustProxy: config.http.trustProxy,
    siweDomain,
    chainIds,
    execution: { service: execution.service },
    ...(autopay ? { autopay: autopay.service } : {}),
  });
  const server = createServer(app);
  const ws = attachWebSocket(server, {
    auth,
    sockets,
    logger,
    allowedOrigins: config.http.allowedOrigins,
    maxPayload: config.firewall.maxMessageBytes,
    handlers: [
      ...chatHandlers(chat, config.chat, autopay?.arming),
      ...createTicketHandlers({ service: execution.service, events: execution.events }),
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
    await runtime.close();
    await container.close();
    closeDatabase();
    throw err;
  }
  logger.info({ host: config.http.host, port: config.http.port }, 'http server listening');
  execution.watcher.start();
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
      await runtime.close(); // the agent and its MCP child; leaves the shared app DB open
      autopay?.executor.stop();
      await execution.watcher.stop();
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

main().catch((err: unknown) => {
  // The logger may not exist yet (bad config), so write to stderr directly.
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});
