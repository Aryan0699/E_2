import { simulationRoutes } from './routes/simulation.routes.js';
import { telemetryRoutes } from './routes/telemetry.routes.js';
import { portfolioRoutes } from './routes/portfolio.routes.js';
import { chatTrace } from '../chat/chat-trace.js';
import { contractAnalyzeRoutes, contractDeployRoutes, contractsRoutes } from './routes/contracts.routes.js';
import type { PlaceholderSource } from '../chat/rehydrate.js';
import cors from 'cors';
import express, { type Express } from 'express';
import type { Auth } from '../auth.js';
import { createExecutionRequestHandler, type ExecutionService } from '../execution/index.js';
import type { InputFirewall } from '../firewall/index.js';
import type { Logger } from '../logger/logger.js';
import { phonebookRoutes } from './routes/phonebook.routes.js';
import { PhonebookService } from './services/phonebook.service.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { requestLogger } from './middleware/request-logger.js';
import { authRoutes } from './routes/auth.routes.js';
import { autopayRoutes } from './routes/autopay.routes.js';
import type { AutopayService } from '../autopay/index.js';
import { cancelPromptRoutes } from './routes/cancel_prompt.routes.js';
import { deleteChatHistoryRoutes } from './routes/delete_chat_history.routes.js';
import { healthRoutes } from './routes/health.routes.js';
import { policyRoutes } from './routes/policy.routes.js';
import { apiKeyRoutes } from './routes/api-keys.routes.js';
import type { ApiKeyStore } from '../secrets/api-keys.js';
import type { FreeTier } from '../secrets/free-tier.js';
import { transactionHistoryRoutes } from './routes/transaction_history.routes.js';
import { transactionHistoryRepository } from '../repositories/transaction-history.repository.js';
import { transactionVisualizationRoutes } from './routes/transaction_visualization.routes.js';
import { transactionVisualizationRepository } from '../repositories/transaction-visualization.repository.js';
import { uploadRoutes } from './routes/upload.routes.js';
import { chatAttachmentRoutes } from './routes/chat-attachments.routes.js';
import type { AttachmentStore } from '../chat/attachment-store.js';
import type { RunRegistry } from './services/cancel_prompt.registry.js';
import type { UploadStore } from './services/upload-store.js';
import type { PolicyService } from './services/policy.service.js';
import type { SessionSockets } from './ws/session-sockets.js';
import { hostContextOf } from './ws/handlers/ticket.handlers.js';
import { chatHistoryRepository } from '../repositories/chat-history.repository.js';

export interface AppDeps {
  readonly auth: Auth;
  readonly firewall: InputFirewall;
  /** Vault reads for putting real values back into analyzer summaries (firewall placeholders). */
  readonly vault?: PlaceholderSource;
  readonly sockets: SessionSockets;
  readonly uploads: UploadStore;
  readonly attachments?: AttachmentStore;
  readonly assertUploadChatOwner?: (chatSessionId: string, userId: string) => void;
  readonly cleanChatVault?: (userId: string, sessionId: string) => void;
  /** Real values back for a chat's owner (vault placeholders), e.g. in transaction titles. */
  readonly rehydrateChat?: (scope: { userId: string; chatSessionId: string }) => (text: string) => string;
  readonly policy?: PolicyService;
  /** Running agent turns; shared with whatever starts them, so a user can stop one. */
  readonly runs: RunRegistry;
  readonly logger: Logger;
  readonly allowedOrigins: readonly string[];
  readonly trustProxy: boolean;
  readonly siweDomain: string;
  readonly chainIds: readonly number[];
  /** Execution tickets (review, claim, report a step, reject). Omitted: no /execution routes. */
  readonly execution?: { readonly service: Pick<ExecutionService, 'getTicket' | 'claimStep' | 'authorizeWallet' | 'submitStep' | 'recoverStep' | 'reconcileAttempt' | 'releaseClaim' | 'reject'> };
  readonly autopay?: AutopayService;
  /** Per-user provider keys (Settings → API keys). Omitted: no /settings/api-keys routes. */
  readonly apiKeys?: ApiKeyStore;
  readonly freeTier?: FreeTier;
  /** The signed-in user's own model key for contract-analysis LLM calls; null = the server's key. */
  readonly modelCredential?: (userId: string) => import('../secrets/api-keys.js').ModelCredential | null;
}

const BEARER = /^Bearer ([A-Za-z0-9_-]+)$/;

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  // Only behind a reverse proxy; otherwise clients could spoof X-Forwarded-For (req.ip).
  app.set('trust proxy', deps.trustProxy ? 1 : false);

  app.use(requestId());
  app.use(requestLogger(deps.logger.child({ module: 'http' })));
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(
    cors({
      origin: [...deps.allowedOrigins],
      methods: ['GET', 'POST', 'PUT', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'Retry-After'],
      maxAge: 600,
    }),
  );
  // Execution tickets: mounted before the JSON parser, because the handler reads (and size-limits) its own body.
  // Same sign-in as everything else: the Bearer token's session decides whose tickets these are. Live updates are
  // on the WebSocket (ticket.subscribe).
  if (deps.execution) {
    app.use(
      '/execution',
      createExecutionRequestHandler({
        service: deps.execution.service,
        authenticate: (req) => {
          const token = BEARER.exec(req.headers.authorization ?? '')?.[1];
          if (!token) return undefined;
          try {
            return hostContextOf(deps.auth.authenticate(token, ['user']));
          } catch {
            return undefined; // invalid, expired or revoked token → 401
          }
        },
        logger: deps.logger,
      }),
    );
  }

  // JSON bodies are small (login is the largest); chat text goes over the WebSocket.
  // Only parses Content-Type: application/json, so file uploads pass through untouched.
  // User-supplied contract code: its own larger body limit, so it is mounted before the app-wide parser.
  app.use('/contracts/analyze', contractAnalyzeRoutes(deps.auth, deps.vault ? { firewall: deps.firewall, vault: deps.vault } : undefined, deps.modelCredential));
  app.use('/contracts/deploy', contractDeployRoutes(deps.auth, deps.vault ? { firewall: deps.firewall, vault: deps.vault } : undefined, deps.modelCredential));
  app.use(express.json({ limit: '32kb' }));

  app.use('/chat/simulations', simulationRoutes(deps.auth));
  // Generated smart contract source (from contract_artifacts), for the chat's "Contract code" button.
  app.use('/contracts', contractsRoutes(deps.auth));
  // Evaluation only: per-turn telemetry written by core for any agent architecture.
  if (process.env['TEST_TELEMETRY'] === '1') app.use('/chat/telemetry', telemetryRoutes(deps.auth));
  app.use('/health', healthRoutes({ firewall: deps.firewall }));
  app.use(
    '/auth',
    authRoutes({ auth: deps.auth, sockets: deps.sockets, siweDomain: deps.siweDomain, chainIds: deps.chainIds }),
  );
  // Images and PDFs never go over the WebSocket: upload here, then reference the uploadId in the chat message.
  app.use('/chat/uploads', uploadRoutes({
    auth: deps.auth,
    uploads: deps.uploads,
    ...(deps.assertUploadChatOwner ? { assertChatOwner: deps.assertUploadChatOwner } : {}),
  }));
  if (deps.attachments) {
    app.use('/chat/attachments', chatAttachmentRoutes({ auth: deps.auth, attachments: deps.attachments }));
  }
  app.use('/phonebook', phonebookRoutes({ auth: deps.auth, phonebook: new PhonebookService() }));
  // The signed-in wallet's holdings with USD values (token allocation).
  app.use('/wallet', portfolioRoutes({ auth: deps.auth }));
  app.use('/autopay', autopayRoutes({ auth: deps.auth, ...(deps.autopay ? { autopay: deps.autopay } : {}) }));
  if (deps.policy) app.use('/policy', policyRoutes({ auth: deps.auth, policy: deps.policy }));
  if (deps.apiKeys) app.use('/settings/api-keys', apiKeyRoutes({ auth: deps.auth, apiKeys: deps.apiKeys, chainIds: deps.chainIds, ...(deps.freeTier ? { freeTier: deps.freeTier } : {}) }));
  // Stop a running prompt, and see which are running (for the Stop button).
  app.use('/chat/runs', cancelPromptRoutes({ auth: deps.auth, runs: deps.runs }));
  // Delete a chat's history (and, with ?transactions=true, its transaction records).
  app.use(
    '/chat/sessions',
    deleteChatHistoryRoutes({
      auth: deps.auth, history: chatHistoryRepository, runs: deps.runs,
      ...(deps.cleanChatVault ? { cleanVault: deps.cleanChatVault } : {}),
      ...(deps.attachments ? { onDeleteAttachments: (keys) => deps.attachments!.scheduleDelete(keys) } : {}),
    }),
  );
  // The caller's transaction history, optionally filtered by ?sessionId, ?timestamp, ?limit.
  app.use('/chat/transactions', transactionVisualizationRoutes({
    auth: deps.auth, visualization: transactionVisualizationRepository, trace: chatTrace,
  }));
  app.use(
    '/chat/transactions',
    transactionHistoryRoutes({ auth: deps.auth, transactions: transactionHistoryRepository,
      ...(deps.rehydrateChat ? { rehydrate: deps.rehydrateChat } : {}) }),
  );

  app.use(notFound());
  app.use(errorHandler(deps.logger.child({ module: 'http' })));
  return app;
}
