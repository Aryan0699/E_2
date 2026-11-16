/**
 * Development server for the user's app: the execution HTTP + SSE endpoints over the real app database, with the
 * background watcher verifying submitted steps on chain.
 *
 *   npm run execution:serve
 *
 * Routes (under EXECUTION_HTTP_BASE_PATH): GET /tickets/:id, POST /tickets/:id/approve, POST /tickets/:id/steps/:n,
 * POST /tickets/:id/reject, GET /tickets/:id/events (SSE). See docs/execution.md.
 *
 * DEVELOPMENT STAND-IN for authentication: the caller is whoever the `x-dev-user` header names (the user id the
 * tickets were created for; `npm run orchestrate -- --prepare --save` uses "dev-user"). Anyone who can reach the
 * port can act as any user, so this refuses NODE_ENV=production and listens on loopback only. A real host passes its
 * own session check as `authenticate`.
 *
 * Needs RPC_URL_<chainId> for every chain a ticket is on (e.g. RPC_URL_31337=http://127.0.0.1:8545).
 */
import { loadConfig } from '../src/config/env.js';
import { closeDatabase, getDb } from '../src/db/index.js';
import {
  createConfiguredExecutionVerifier,
  createExecutionHttpServer,
  createExecutionRuntime,
} from '../src/execution/index.js';
import { createLogger, setLogger } from '../src/logger/logger.js';
import { executionTicketStore } from '../src/repositories/execution-tickets/index.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'execution-serve', fd: 2 });
  setLogger(logger);
  const { http, rpcUrls } = config.execution;
  if (config.nodeEnv === 'production') {
    logger.error({}, 'execution:serve uses a development authentication stand-in and refuses NODE_ENV=production');
    return 2;
  }
  if (!LOOPBACK.has(http.host)) {
    logger.error({ host: http.host }, 'execution:serve listens on loopback only (EXECUTION_HTTP_HOST)');
    return 2;
  }

  getDb(); // open (and migrate) the app database before resuming pending steps
  const runtime = createExecutionRuntime({
    store: executionTicketStore,
    verifier: createConfiguredExecutionVerifier(config.execution),
  });
  const server = createExecutionHttpServer({
    service: runtime.service,
    events: runtime.events,
    authenticate: (request) => {
      const userId = request.headers['x-dev-user'];
      return typeof userId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(userId)
        ? { userId, sessionId: 'dev', source: 'USER' }
        : undefined;
    },
    basePath: http.basePath,
    allowedOrigins: http.allowedOrigins,
    heartbeatMs: http.heartbeatMs,
    maxStreamsPerUser: http.maxStreamsPerUser,
  });

  runtime.watcher.start();
  await new Promise<void>((resolve) => server.server.listen(http.port, http.host, resolve));
  logger.info({
    url: `http://${http.host}:${http.port}${http.basePath}`,
    chains: Object.keys(rpcUrls).map(Number),
    allowedOrigins: http.allowedOrigins,
  }, 'execution server listening (development authentication: x-dev-user header)');

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  logger.info({}, 'shutting down');
  await server.close();
  await runtime.watcher.stop();
  closeDatabase();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`execution:serve failed: ${error instanceof Error ? error.name : typeof error}\n`);
    process.exit(1);
  },
);
