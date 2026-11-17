import { createServer } from 'node:http';
import { createPublicClient, http } from 'viem';
import { Auth } from '../auth.js';
import { ConfigError, loadConfig, setConfig, type AppConfig } from '../config/env.js';
import { createFirewallContainer } from '../container.js';
import { closeDatabase, getDb } from '../db/index.js';
import { createConfiguredExecutionVerifier, createExecutionRuntime } from '../execution/index.js';
import { executionTicketStore } from '../repositories/execution-tickets/index.js';
import { createLogger, setLogger } from '../logger/logger.js';
import { userPolicyStore } from '../repositories/user-policy.repository.js';
import { acrossWalletPolicyStore } from '../repositories/across-wallet-policy.repository.js';
import { DbUserStore } from '../users/database.js';
import { createApp } from './app.js';
import { RunRegistry } from './services/cancel_prompt.registry.js';
import { UploadStore } from './services/upload-store.js';
import { createTicketHandlers } from './ws/handlers/ticket.handlers.js';
import { createPolicyService } from './services/policy.service.js';
import { attachWebSocket } from './ws/ws-server.js';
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

  // Built once and shared: they hold a DB connection, a Python process and in-memory sessions.
  const container = createFirewallContainer(config, logger);
  const auth = new Auth({
    domain: siweDomain,
    chainIds,
    client: createPublicClient({ transport: http(rpcUrl) }),
    users: new DbUserStore(),
    ...loginLimits(),
  });
  const sockets = new SessionSockets();
  const uploads = new UploadStore();
  const policy = createPolicyService(userPolicyStore, acrossWalletPolicyStore);
  // One shared instance: the stop routes and (later) the chat handler that starts runs must use the same one.
  const runs = new RunRegistry();
  // Execution tickets: the service (review, approve, report a step, reject), the event bus every change is published
  // on (pushed to clients over the WebSocket), and the watcher that verifies sent steps on chain in the background.
  getDb(); // open (and migrate) the app database before the watcher resumes pending steps
  const execution = createExecutionRuntime({
    store: executionTicketStore,
    verifier: createConfiguredExecutionVerifier(config.execution),
  });

  const app = createApp({
    auth,
    firewall: container.firewall,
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
  });
  const server = createServer(app);
  const ws = attachWebSocket(server, {
    auth,
    sockets,
    logger,
    allowedOrigins: config.http.allowedOrigins,
    maxPayload: config.firewall.maxMessageBytes,
    handlers: [...createTicketHandlers({ service: execution.service, events: execution.events })],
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
    // e.g. port already in use: release the vault DB before exiting.
    await ws.close();
    await container.close();
    closeDatabase();
    throw err;
  }
  logger.info({ host: config.http.host, port: config.http.port }, 'http server listening');
  execution.watcher.start();

  // Loading the firewall model can take minutes. Listen first and report progress on
  // /health/ready, instead of leaving the port closed with no way to tell why.
  container.firewall
    .start()
    .then(() => logger.info('firewall ready'))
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
      await execution.watcher.stop();
      await container.close(); // stops the Python worker and the vault DB
      closeDatabase(); // the app database (tickets, runs)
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
