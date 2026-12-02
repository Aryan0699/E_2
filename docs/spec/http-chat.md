# HTTP/WebSocket server, chat service and authentication

## 1. Purpose & scope

> **Last verified against code:** 2026-12-01 (branch `single_agent_and_planner_agent`, `05869e8`). Auth internals, SIWE, sessions and the policy unlock live in [auth-and-sessions.md](auth-and-sessions.md). Autopay lives in [autopay.md](autopay.md). Contacts, blocked addresses, reference scoping and the reference gate's trust rules live in [phonebook-and-references.md](phonebook-and-references.md). This document covers the network edge and the chat turn.

This module is the `core` daemon's network edge. [`server.ts`](../../core/src/http/server.ts) is the process entry point: it loads config, opens the app DB, builds the firewall container, `Auth` (with `DbUserStore` and `DbSessionStore`, so accounts **and** session tokens persist in the app DB), the execution service and `StepWatcher`, the optional Autopay stack, the agent runtime (loaded dynamically from `CHAT_AGENT_MODULE`), the chat service, then serves an Express REST API and a WebSocket endpoint (`/ws`) on one HTTP port. It also owns graceful shutdown. Chat runs over the WebSocket. Each `chat.send` goes through ownership and limit checks, takes a per-chat lock (`RunRegistry`), validates the execution mode (wallet or per-request Autopay), extracts up to four attachments, passes the input firewall (typed text as `USER`, attachment evidence as `EXTERNAL`), runs one agent turn through the `ChatAgentRuntime` port, and returns a reply whose placeholders are rehydrated for the owner only. The module also provides the *reference gate* the agent runtime uses on every tool call. REST also covers phonebook, policy (with a password unlock for writes), uploads, run cancel/status, chat-history deletion, transaction history/stats/flow/approvals, reviewed-simulation preview and Autopay. Live execution-ticket updates, monthly stats, workflow progress and advanced-mode traces go over the WebSocket.

**New since the 2026-11-30 revision:** per-request Autopay opt-in (`executionMode`/`autopaySessionId` on `chat.send`, `/autopay/*` routes); `workflowReply` and `chat.workflow.subscribe`; `chat.rename`; `chat.seed_review`; `chat.settings.get/set` and `chat.trace.subscribe` (advanced mode); multi-attachment uploads (up to 4 per prompt, 10 per chat, capacity and discard endpoints); `GET /chat/simulations/:id`; `GET /chat/transactions/stats/month`, `/:ticketId/flow`, `/approvals`; `stats.month.*` and `ticket.watch_submitted/verify_step` WS ops; execution routes `claim/authorize/release/recover` (wallet claims with attempt IDs); `POST /policy/unlock`; `SessionStore` persisted in `auth_sessions`; `allowedChains`/`walletChainId` passed to the runtime; `StepWatcher` and the `mayRequestWallet` guard.

| File | Lines | Role |
|---|---:|---|
| [auth.ts](../../core/src/auth.ts) | 428 | `Auth`: sign-up, password login with lockout, SIWE sign-in, session/agent tokens, policy unlock, guard, revoke; scrypt hashing. See [auth-and-sessions.md](auth-and-sessions.md) |
| [http/server.ts](../../core/src/http/server.ts) | 332 | Process bootstrap, wiring (execution service, `StepWatcher`, Autopay, chat trace), listen, background firewall start, shutdown order |
| [http/app.ts](../../core/src/http/app.ts) | 138 | Express app: middleware stack, route mounting, `/execution` handler |
| [http/errors.ts](../../core/src/http/errors.ts) | 81 | `HttpError`, `toErrorResponse` (single error→status/code mapping for REST and WS) |
| [http/express.d.ts](../../core/src/http/express.d.ts) | 15 | Adds `req.id` and `req.auth` to Express `Request` |
| [http/controllers/auth.controller.ts](../../core/src/http/controllers/auth.controller.ts) | 94 | `/auth/*` handlers and body schemas |
| [http/controllers/cancel_prompt.controller.ts](../../core/src/http/controllers/cancel_prompt.controller.ts) | 87 | `/chat/runs/*` handlers |
| [http/controllers/delete_chat_history.controller.ts](../../core/src/http/controllers/delete_chat_history.controller.ts) | 61 | `DELETE /chat/sessions/:sessionId` |
| [http/controllers/health.controller.ts](../../core/src/http/controllers/health.controller.ts) | 41 | `/health/live`, `/health/ready` |
| [http/controllers/phonebook.controller.ts](../../core/src/http/controllers/phonebook.controller.ts) | 76 | `/phonebook/*` handlers and schemas |
| [http/controllers/policy.controller.ts](../../core/src/http/controllers/policy.controller.ts) | 24 | `/policy/*` handlers |
| [http/controllers/transaction_history.controller.ts](../../core/src/http/controllers/transaction_history.controller.ts) | 80 | `GET /chat/transactions` |
| [http/controllers/upload.controller.ts](../../core/src/http/controllers/upload.controller.ts) | 85 | `POST /chat/uploads`, magic-byte sniffing |
| [http/middleware/authenticate.ts](../../core/src/http/middleware/authenticate.ts) | 19 | Bearer-token guard → `req.auth` |
| [http/middleware/error-handler.ts](../../core/src/http/middleware/error-handler.ts) | 29 | 404 fallback + JSON error handler |
| [http/middleware/request-id.ts](../../core/src/http/middleware/request-id.ts) | 16 | `X-Request-Id` assignment/echo |
| [http/middleware/request-logger.ts](../../core/src/http/middleware/request-logger.ts) | 26 | One log line per request |
| [http/middleware/validate.ts](../../core/src/http/middleware/validate.ts) | 14 | zod body validation |
| [http/routes/auth.routes.ts](../../core/src/http/routes/auth.routes.ts) | 28 | `/auth` router |
| [http/routes/cancel_prompt.routes.ts](../../core/src/http/routes/cancel_prompt.routes.ts) | 33 | `/chat/runs` router |
| [http/routes/delete_chat_history.routes.ts](../../core/src/http/routes/delete_chat_history.routes.ts) | 29 | `/chat/sessions` router |
| [http/routes/health.routes.ts](../../core/src/http/routes/health.routes.ts) | 12 | `/health` router |
| [http/routes/phonebook.routes.ts](../../core/src/http/routes/phonebook.routes.ts) | 40 | `/phonebook` router |
| [http/routes/policy.routes.ts](../../core/src/http/routes/policy.routes.ts) | 28 | `/policy` router |
| [http/routes/autopay.routes.ts](../../core/src/http/routes/autopay.routes.ts) | 106 | `/autopay/*` routes (user actor only; 503 `AUTOPAY_DISABLED` when off). See [autopay.md](autopay.md) |
| [http/routes/simulation.routes.ts](../../core/src/http/routes/simulation.routes.ts) | 29 | `GET /chat/simulations/:id`: owner-only reviewed simulation preview |
| [http/routes/transaction_visualization.routes.ts](../../core/src/http/routes/transaction_visualization.routes.ts) | 39 | `GET /chat/transactions/stats/month`, `/:ticketId/flow` |
| [http/middleware/require-policy-unlock.ts](../../core/src/http/middleware/require-policy-unlock.ts) | 10 | Gate on policy writes (see auth-and-sessions.md) |
| [http/ws/handlers/stats.handlers.ts](../../core/src/http/ws/handlers/stats.handlers.ts) | 58 | `stats.month.subscribe/unsubscribe` |
| [execution/http/execution-http.ts](../../core/src/execution/http/execution-http.ts) | 228 | `node:http` handler mounted at `/execution` (documented in [execution.md](execution.md)) |
| [http/routes/transaction_history.routes.ts](../../core/src/http/routes/transaction_history.routes.ts) | 34 | `/chat/transactions` router |
| [http/routes/upload.routes.ts](../../core/src/http/routes/upload.routes.ts) | 26 | `/chat/uploads` router, raw body limit |
| [http/services/cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts) | 194 | `RunRegistry`: in-memory live runs, AbortControllers, per-chat lock |
| [http/services/phonebook.service.ts](../../core/src/http/services/phonebook.service.ts) | 61 | Phonebook DB calls → HTTP errors |
| [http/services/policy.service.ts](../../core/src/http/services/policy.service.ts) | 120 | Per-wallet and across-wallet policy read/update with validation |
| [http/services/upload-store.ts](../../core/src/http/services/upload-store.ts) | 179 | In-memory TTL store for uploaded files |
| [http/ws/connection.ts](../../core/src/http/ws/connection.ts) | 109 | Per-socket state: session, expiry timer, rate limit, backpressure, subscriptions |
| [http/ws/dispatcher.ts](../../core/src/http/ws/dispatcher.ts) | 138 | WS message pipeline: rate → JSON → envelope → auth → handler → re-auth → validate |
| [http/ws/protocol.ts](../../core/src/http/ws/protocol.ts) | 108 | `WS_PATH`, close codes, envelope schemas, `ServerMessage` union |
| [http/ws/session-sockets.ts](../../core/src/http/ws/session-sockets.ts) | 32 | auth-session → open sockets index (for logout) |
| [http/ws/ws-server.ts](../../core/src/http/ws/ws-server.ts) | 117 | Upgrade handling, Origin check, auth timeout, heartbeat, close |
| [http/ws/handlers/chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts) | 236 | `chat.create/list/send/history/cancel` |
| [http/ws/handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts) | 143 | `ticket.subscribe/unsubscribe`; `hostContextOf` |
| [chat/agent-runtime.ts](../../core/src/chat/agent-runtime.ts) | 145 | Types-only port between core and an agent runtime |
| [chat/chat.service.ts](../../core/src/chat/chat.service.ts) | 529 | `ChatService`: one turn, cancel, list, history |
| [chat/chat-sessions.ts](../../core/src/chat/chat-sessions.ts) | 76 | Chat ownership in `agent_sessions`, list, startup recovery |
| [chat/reference-gate.ts](../../core/src/chat/reference-gate.ts) | 127 | `createReferenceGate`: placeholder→real value in tool args, value→placeholder in tool output |
| [chat/rehydrate.ts](../../core/src/chat/rehydrate.ts) | 45 | `createRehydrator`: placeholders→real values for the owner's socket |
| [chat/chat-trace.ts](../../core/src/chat/chat-trace.ts) | 101 | Advanced-mode trace events (`chat_trace_events`), blocked-reply history, ticket execution events |
| [chat/document-extraction.ts](../../core/src/chat/document-extraction.ts) | 214 | PDF/image text extraction for attachments (OCR for scanned/image pages) |
| [scripts/chat-client.ts](../../core/scripts/chat-client.ts) | 122 | Dev CLI: sign-up/login/SIWE, then interactive chat over `/ws` |
| [scripts/get-session-token.ts](../../core/scripts/get-session-token.ts) | 84 | Dev CLI: prints a fresh session token |

## 2. Architecture

```
                           ┌──────────────────────── node:http Server (HTTP_HOST:HTTP_PORT) ───────────────────────┐
 browser / CLI ── REST ──▶ │ Express app (app.ts)                                                                  │
                           │  requestId → requestLogger → nosniff → cors → [/execution → execution handler]       │
                           │  → express.json(32kb) → /chat/simulations /health /auth /chat/uploads /phonebook      │
                           │    /autopay /policy /chat/runs /chat/sessions /chat/transactions → notFound →         │
                           │    errorHandler(toErrorResponse)                                                      │
                           │        │ authenticate(auth, actors) ──▶ Auth.authenticate(token)                       │
                           │                                                                                       │
 browser / CLI ── WS /ws ─▶│ ws-server.ts (upgrade: path + Origin check, auth timeout 5s, heartbeat 30s)           │
                           │   Connection (per socket) ──▶ Dispatcher.dispatch                                      │
                           │      rate/JSON/envelope → "auth" (Auth.authenticate, SessionSockets.add)               │
                           │      → handler lookup → Auth.authenticate(token, handler.allowed) → zod → handle()     │
                           │         ├─ chat.handlers ──▶ ChatService (+ AutopayArming, chatTrace, ExecutionService)│
                           │         ├─ ticket.handlers ──▶ ExecutionService / ExecutionEvents                      │
                           │         └─ stats.handlers ──▶ TransactionVisualizationRepository / ExecutionEvents     │
                           └───────────────────────────────────────────────────────────────────────────────────────┘

 ChatService.send ──▶ ChatSessionStore.assertOwner (chat-sessions.ts → app DB agent_sessions)
          │──▶ RunRegistry.start (per-chat lock, AbortController)  ◀── /chat/runs/:id/stop, chat.cancel, shutdown abortAll
          │──▶ uploads.takeMany + document-extraction (≤4 files) → attachment evidence (EXTERNAL firewall pass)
          │──▶ firewall.run(...)  (core/src/firewall)  → verdict + sanitizedPrompt (placeholders)
          │──▶ ChatAgentRuntime.handle(sanitized, host, {signal, onEvent})  (agents/openai-sdk, loaded dynamically)
          │         └─ tool calls ─▶ ReferenceGate.resolveArgs / maskOutput (reference-gate.ts)
          │                              └─ vault.findMappingsByName (USER and EXTERNAL) / listMappings; contact and
          │                                 person placeholders are refused (the model must call the `resolve` tool)
          └──▶ createRehydrator(vault, scope)(turn.text) → emit chat.answer|question → Connection.send
```

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Used by |
|---|---|---|
| `UserRecord`, `UserStore` (types) | auth.ts | [core/src/users/database.ts](../../core/src/users/database.ts) (`DbUserStore`) |
| `ChatAgentRuntime`, `CreateChatAgentRuntime`, `ChatHost`, `ChatTurn`, `ChatEvent`, … | chat/agent-runtime.ts | [agents/openai-sdk/src/chat-runtime.ts](../../agents/openai-sdk/src/minimal/chat-runtime.ts) (implements `createChatAgentRuntime`) |
| `ReferenceGate`, `ChatScope` | chat/agent-runtime.ts | [agents/openai-sdk/src/adapters/resolving-mcp-server.ts](../../agents/openai-sdk/src/adapters/resolving-mcp-server.ts), [core/src/mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts), [core/src/mcp/mcp_tools/reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) |
| REST + WS wire protocol | app.ts / ws/protocol.ts | frontend: `frontend/src/features/chat/{chatSocket,backend,accountSignIn}.ts`, `frontend/src/features/realtime/socket.ts` (network clients, no imports) |

Everything else in this module is used only inside this module, by `server.ts`, and by tests.

### 3b. Imports from other modules

| Imported | From | Purpose |
|---|---|---|
| `loadConfig`, `setConfig`, `ConfigError`, `AppConfig` | core/src/config/env.ts | configuration |
| `createLogger`, `setLogger`, `Logger` | core/src/logger/logger.ts | logging |
| `initDatabase`, `getDb`, `closeDatabase`, `execute`, `query`, `queryOne`, `transaction` | core/src/db | app DB lifecycle; SQL in chat-sessions.ts |
| `createFirewallContainer` | core/src/container.ts | `{ firewall, vault, close }` |
| `InputFirewall`, `FirewallInput`, `FirewallResult`, `FirewallError` | core/src/firewall | `run`, `start`, `health`; error mapping |
| `createExecutionService`, `createInProcessExecutionEvents`, `StepWatcher`, `createConfiguredExecutionVerifier`, `createExecutionRequestHandler`, `ExecutionService`, `ExecutionEvents`, `TicketUpdate` | core/src/execution | tickets service, events, watcher, `/execution` handler |
| `STATUS_BY_CODE` | core/src/execution/http/execution-http.ts | ticket error → status in WS |
| `isTerminal` | core/src/domain/execution-ticket.ts | end of ticket subscription |
| `HostContext` (type) | core/src/orchestrator | identity shape for the execution service |
| `executionTicketStore`, `userPolicyStore`, `acrossWalletPolicyStore`, `chatHistoryRepository`, `transactionHistoryRepository` | core/src/repositories | DB access |
| `MappingFilter/Row`, `ResolutionFilter/Row/Scope`, `VaultRepository`, `Category`, `Source` | core/src/repositories/vault | vault reads/writes |
| `AutopayService`, `AutopayArming`, `AutopayExecutor`, `AutopayKeystore`, `AutopayCrypto`, `createMasterKeyProvider`, `withAutopayAccount`, `autopayRepository` | core/src/autopay | Autopay wiring (see autopay.md) |
| `chatTrace`, `executionTicketStore`, `transactionVisualizationRepository` | core/src/chat, repositories | trace, tickets, stats |
| `PolicyUpdateSchema`, `AcrossWalletLimitsUpdateSchema`, `PolicyConfigError`, `parseUserConfigurables`, `parseAcrossWalletLimits` | core/src/policy/config-loader.ts | policy schemas/parsing |
| `validatePolicyLimits`, `validateAcrossWalletLimits` | core/src/policy/policy_validator.ts | cross-field policy checks |
| `addContact`, `getContact`, …, `PhonebookContact`, `BlockedContactEntry` | core/src/phonebook/database.ts | phonebook persistence |
| `DbUserStore` | core/src/users/database.ts | accounts in app DB |
| `Address`, `ResolutionContext` (types) | core/src/reference-resolver.ts | session address type; `toResolutionContext` |
| `viem`, `viem/siwe`, `viem/ens`, `viem/chains` | npm | SIWE parse/verify, nonce, ENS |
| `express`, `cors`, `ws`, `zod` | npm | server, WS, validation |

## 4. Per-file reference

### 4.1 [auth.ts](../../core/src/auth.ts)

Accounts, login, SIWE, sessions, agent tokens, lockout and the policy-write unlock. This is fully specified in **[auth-and-sessions.md](auth-and-sessions.md)**; only the facts the HTTP edge depends on are repeated here:

- `Auth.authenticate(token, allowed)` is the single check behind REST `authenticate()`, the WS dispatcher (every message) and `/execution`'s `authenticate` callback. It throws `AuthError(code)`.
- Server wiring (`server.ts`): `new Auth({ domain, chainIds, client, sessionTtlMs: AUTH_SESSION_TTL_MS, users: new DbUserStore(), sessions: new DbSessionStore(), maxFailedLogins, lockoutMs })`. Sessions are persisted in `auth_sessions` (migration 26) and so survive a restart. Nonces, login tokens, failure counters and policy unlocks are still in memory.
- `Session` carries `authSessionId` (not `sessionId`), `userId`, `address`, `accountType`, `chainId`, `actor`, `expiresAt`.

### 4.2 [http/server.ts](../../core/src/http/server.ts)

Entry point (runs `main()` at import time). Constant `SHUTDOWN_TIMEOUT_MS = 15 000`.

- `requireServerConfig(config) → { siweDomain, chainIds, rpcUrl }`: throws `ConfigError` listing each missing `HTTP_ALLOWED_ORIGINS`, `AUTH_SIWE_DOMAIN`, `AUTH_CHAIN_IDS`, `AUTH_RPC_URL`.
- `loadChatRuntime(modulePath, logger, references, execution, runTimeoutMs)`: `import(pathToFileURL(modulePath))`; throws if `createChatAgentRuntime` is not a function; calls it with `{ logger: child({module:'agent'}), references, execution, runTimeoutMs }`.
- `loginLimits()`: reads `AUTH_MAX_FAILED_LOGINS` (default 3) and `AUTH_LOCKOUT_MINUTES` (default 15) **directly from `process.env`** (not through `EnvSchema`). `ConfigError` if not a positive integer.
- `main()` order:
  1. `loadConfig` → `setConfig`; `createLogger` → `setLogger`; `requireServerConfig`.
  2. `initDatabase()`; `recoverInterruptedRuns()` (marks `running` runs without `workflow_json` as failed/`interrupted`; planned workflows are left for the agent's own reconciliation).
  3. `createFirewallContainer`; `new Auth({... DbUserStore, DbSessionStore, ...loginLimits()})`.
  4. `SessionSockets`, `UploadStore`, `createPolicyService`, `RunRegistry`.
  5. `references = withAutopayAccount(createReferenceGate({vault}), { repository: autopayRepository, enabled: config.autopay.enabled })`. Then `initDatabase({ vault })` again (the app DB is already open; this passes the vault to the DB layer).
  6. `createExecutionService({ mayRequestWallet, onStepSubmitted: step => stepWatcher.track, store: executionTicketStore, verifier: createConfiguredExecutionVerifier(config.execution), events: createInProcessExecutionEvents(), logger })`; `new StepWatcher(...).start()`. `mayRequestWallet` refuses wallet prompts for tickets whose root planned workflow is no longer `running`/`awaiting_execution`.
  7. `await loadChatRuntime(...)`: starts the agent and its MCP child before listening.
  8. `new ChatService({ runtime, firewall, firewallReady, runs, vault, sessions, logger, limits: config.chat, uploads, policy: userPolicyStore, trace: chatTrace })`.
  9. `chatTrace.onTicket(...)`: subscribes to a ticket's events and appends `execution` trace rows for the owning turn until the ticket is terminal.
  10. If `config.autopay.enabled`: `createMasterKeyProvider(...)`; `master.getKey().fill(0)` (fail at startup if the KEK is unreachable); build `AutopayArming`, `AutopayKeystore`, `AutopayService`, `AutopayExecutor`. Chains are `AUTH_CHAIN_IDS` that also have an `RPC_URL_<id>`.
  11. `createApp({... execution: { service }, autopay: autopay?.service })`; `createServer(app)`; `attachWebSocket(server, { maxPayload: config.firewall.maxMessageBytes, handlers: [...chatHandlers(chat, config.chat, autopay?.arming, executionService), ...createTicketHandlers(...), ...createStatsHandlers(...)] })`.
  12. `server.listen(port, host)`. On a listen error: `ws.close()`, `stepWatcher.stop()`, `runtime.close()`, `container.close()`, `closeDatabase()`, rethrow.
  13. `autopay?.executor.start()`. `container.firewall.start()` runs in the background; `firewallReady = true` on success, failure only logged.
  14. SIGINT/SIGTERM → `shutdown`.
- `shutdown(signal)`: a second signal → `process.exit(1)`. Stops the Autopay executor first. An unref'd 15 s timer forces `exit(1)`. Order: `runs.abortAll` → `ws.close()` → `server.close()` + `closeIdleConnections()` → `stepWatcher.stop()` → `runtime.close()` → `container.close()` → `closeDatabase()` → `exit(0)`.
- Top level: `main().catch` prints `ConfigError.message` (or the error object) to stderr and exits 1.

### 4.3 [http/app.ts](../../core/src/http/app.ts)

`AppDeps`: `auth`, `firewall`, `sockets`, `uploads`, `assertUploadChatOwner?`, `cleanChatVault?`, `policy?` (no `/policy` routes if absent), `runs`, `logger`, `allowedOrigins`, `trustProxy`, `siweDomain`, `chainIds`, `execution?: { service: Pick<ExecutionService,'getTicket'|'claimStep'|'authorizeWallet'|'submitStep'|'recoverStep'|'releaseClaim'|'reject'> }`, `autopay?`. `BEARER = /^Bearer ([A-Za-z0-9_-]+)$/`.

`createApp(deps): Express`, middleware in order:
1. `x-powered-by` disabled. `trust proxy` = 1 if `trustProxy`, otherwise false.
2. `requestId()`, `requestLogger(...)`, header `X-Content-Type-Options: nosniff`.
3. `cors({ origin: allowedOrigins, methods: GET/POST/PUT/DELETE, allowedHeaders: Authorization, Content-Type, X-Request-Id, exposedHeaders: X-Request-Id, Retry-After, maxAge: 600 })`. `credentials` is not enabled (bearer tokens are not cookies).
4. If `execution`: `/execution` → `createExecutionRequestHandler({ service, authenticate, logger })`, mounted **before** the JSON parser (it reads its own body, 16 KiB cap, JSON only). `authenticate(req)` returns `hostContextOf(auth.authenticate(token, ['user']))` or `undefined` (→ 401). Routes: [execution.md](execution.md).
5. `express.json({ limit: '32kb' })`.
6. Routers: `/chat/simulations`, `/health`, `/auth`, `/chat/uploads`, `/phonebook` (with `new PhonebookService()`), `/autopay` (always mounted; each handler answers 503 `AUTOPAY_DISABLED` when the service is absent, except `GET /autopay` which reports `available:false`), `/policy` (optional), `/chat/runs`, `/chat/sessions`, then `/chat/transactions` twice (visualization router first, then history router).
7. `notFound()`, `errorHandler(...)`.

### 4.4 [http/errors.ts](../../core/src/http/errors.ts)

- `class HttpError extends Error { constructor(readonly status: number, readonly code: string, message?: string) }`. `message` defaults to `code`.
- `interface ErrorResponse { status; code; message; issues?: {path, message}[] }`.
- `AUTH_STATUS`: MESSAGE_INVALID 400. NONCE_INVALID, SIGNATURE_INVALID, TOKEN_INVALID, TOKEN_EXPIRED, CREDENTIALS_INVALID 401. CHAIN_NOT_ALLOWED, ACTOR_NOT_ALLOWED 403. USERNAME_TAKEN, WALLET_TAKEN 409. ACCOUNT_LOCKED 429. POLICY_PASSWORD_REQUIRED 423.
- `toErrorResponse(error): ErrorResponse`, checked in order:
  1. `HttpError` → its status/code/message.
  2. `AuthError` → `AUTH_STATUS[code]`, message = code.
  3. `RunAlreadyActiveError` → 409 `CHAT_BUSY`.
  4. `FirewallError` → 503 `FIREWALL_UNAVAILABLE`.
  5. `ZodError` → 400 `VALIDATION_FAILED` + `issues` (path joined with `.`).
  6. Exposed body-parser errors (`expose===true`, 4xx) → status, `code = error.type ?? 'BAD_REQUEST'`.
  7. Anything else → 500 `INTERNAL_ERROR` "Internal server error".
- `isExposedHttpError` (internal): the type guard for case 6.

### 4.5 [http/express.d.ts](../../core/src/http/express.d.ts)

Global augmentation of `Express.Request`: `id: string` (request-id middleware), `auth?: { token: string; session: Session }` (authenticate middleware).

### 4.6 Middleware

| File | Export | Behaviour |
|---|---|---|
| [authenticate.ts](../../core/src/http/middleware/authenticate.ts) | `authenticate(auth, allowed): RequestHandler` | Parses `Authorization` with `BEARER`. A missing or malformed header throws `AuthError('TOKEN_INVALID')` synchronously (Express 5 catches it). Sets `req.auth = { token, session: auth.authenticate(token, allowed) }` |
| [error-handler.ts](../../core/src/http/middleware/error-handler.ts) | `notFound()` | Throws `HttpError(404,'NOT_FOUND','Route not found')` |
| | `errorHandler(logger)` | `toErrorResponse`. Logs `{err, requestId}` when status ≥ 500. If headers were already sent → `res.end()`. On 401 sets `WWW-Authenticate: Bearer`. Body: `{ code, message, requestId, issues? }` |
| [request-id.ts](../../core/src/http/middleware/request-id.ts) | `requestId()` | Accepts the client's `X-Request-Id` if it matches `/^[A-Za-z0-9._-]{1,128}$/`, otherwise generates a `randomUUID()`. Echoes it in the response header |
| [request-logger.ts](../../core/src/http/middleware/request-logger.ts) | `requestLogger(logger)` | On `finish`, logs `{requestId, method, path (no query), status, durationMs}` at error (≥500), warn (≥400) or info |
| [validate.ts](../../core/src/http/middleware/validate.ts) | `validateBody(schema)` | `req.body = schema.parse(req.body)`. A `ZodError` becomes a 400 |

### 4.7 Controllers & routes

**auth** ([controller](../../core/src/http/controllers/auth.controller.ts), [routes](../../core/src/http/routes/auth.routes.ts))
- Schemas:
  - `Username = string.trim().min(3).max(32).regex(/^[a-zA-Z0-9_.-]+$/)`. `Password = string.min(8).max(256)`.
  - `SignupBody = strictObject({username: Username, password: Password})`.
  - `LoginBody = strictObject({username: string 1..64, password: string 1..256})` (no length rules, so older accounts can still log in).
  - `WalletLoginBody = strictObject({loginToken: string 1..128, message: string 1..4096, signature: /^0x[0-9a-fA-F]+$/ max 20000, accountType: enum('eoa','simple','kernel')})`.
- `AuthControllerDeps { auth, sockets, siweDomain, chainIds }`.
- `createAuthController(deps) → { signup, login, nonce, walletLogin, me, logout }`:
  - `signup`: 201 `auth.signUp(...)`.
  - `login`: sets `Cache-Control: no-store`, 200 `LoginResult`.
  - `nonce`: no-store, `{ nonce, domain: siweDomain, chainIds }`.
  - `walletLogin`: `auth.signIn`, then `auth.authenticate(token,['user'])`. No-store. `{ token, userId, expiresAt, address, chainId, accountType }`.
  - `me`: `{ userId, address, chainId, accountType, expiresAt }`.
  - `logout`: `auth.revoke(token)`, then `sockets.closeSession(sessionId, 4410, 'logged out')`. 204.
- `authRoutes(deps)`: wires the routes in the endpoint table (§5.1). `/me` allows `['user','agent']`. `/logout` allows `['user']`.

**cancel_prompt** ([controller](../../core/src/http/controllers/cancel_prompt.controller.ts), [routes](../../core/src/http/routes/cancel_prompt.routes.ts))
- `CANCEL_PROMPT_ERRORS = { RUN_NOT_FOUND, RUN_ALREADY_FINISHED, SERVER_SHUTTING_DOWN }`.
- `StopRunBody = strictObject({ reason?: string.trim().min(1).max(200) }).default({})`. `RunIdParam = /^[A-Za-z0-9_-]{1,64}$/`.
- `createCancelPromptController({runs}) → { stop, status, active }`:
  - `stop` maps `runs.stop` results: `stopping` → 202 `{runId, status:'stopping'}`. `not_found` → 404 `RUN_NOT_FOUND`. `finished` → 409 `RUN_ALREADY_FINISHED` ("…(finalStatus)"). `shutting_down` → 503 `SERVER_SHUTTING_DOWN`.
  - `status` returns `RunView` (no-store), or 404.
  - `active` returns `{ runs: RunView[] }` (no-store).
- Internal: `userIdOf(req)` reads `req.auth!.session.userId`. `notFound()` builds the 404 `HttpError`.
- Routes: `/active` is registered before `/:runId`. On stop, auth runs before body validation.

**delete_chat_history** ([controller](../../core/src/http/controllers/delete_chat_history.controller.ts), [routes](../../core/src/http/routes/delete_chat_history.routes.ts))
- `DELETE_CHAT_HISTORY_ERRORS = { SESSION_NOT_FOUND, SESSION_HAS_ACTIVE_RUN }`. `SessionIdParam = /^[A-Za-z0-9_-]{1,128}$/`.
- `DeleteQuery = object({ transactions?: enum('true','false') }) → { includeTransactions }`. The object is non-strict, so unknown query keys are ignored.
- `deleteHistory`: if `runs.listActive(userId)` has a run for this sessionId → 409. Otherwise `history.deleteSession({sessionId, userId, includeTransactions}, cleanVault)`. In one DB transaction: deletes this chat's `reference_origins`; with `includeTransactions` deletes `transaction_attempts`, otherwise marks non-published attempts `abandoned`; deletes `agent_steps`/`agent_messages`/`agent_runs`/`agent_sessions` (`chat_trace_events` follows by `ON DELETE CASCADE`); with `includeTransactions` also `execution_trxn_reference`, `trxn_status` and `simulation_results` for this chat and user. Then calls `cleanVault(userId, sessionId)` (`vault.deleteChatMappings`) inside the transaction, so a vault failure rolls the chat deletion back. Autopay rows (`autopay_results`, ledger, audit) are **not** touched (the ledger and audit tables are append-only by trigger). `not_found` → 404. Success → 200 `{ sessionId, includeTransactions, deleted }`.

**health** ([controller](../../core/src/http/controllers/health.controller.ts), [routes](../../core/src/http/routes/health.routes.ts))
- `READY_TIMEOUT_MS = 5000`.
- `live` always returns `{status:'ok'}`.
- `ready` (no-store): `withTimeout(firewall.health(), 5s)`. If `worker === 'ready'` → 200, otherwise 503 `{status: 'ready'|'not_ready', firewall: {worker, components}}`. A throw or timeout → 503 `{status:'not_ready', firewall:{worker:'unreachable'}}`.
- `withTimeout<T>(promise, ms)` (internal): races a rejecting timer and clears it in `finally`.

**phonebook** ([controller](../../core/src/http/controllers/phonebook.controller.ts), [routes](../../core/src/http/routes/phonebook.routes.ts))
- Field schemas: `name = string.trim().min(1).max(64)`. `address = string.trim()` refined by `isAddress(v, {strict:false})`, then lowercased.
- Body schemas (all non-strict `z.object`): `contactSchema {name, address}`, `deleteContactSchema {name}`, `blockContactSchema {blockedAddress: address, name?: string.trim().max(64)}`, `unblockContactSchema {blockedAddress}`.
- `userIdOf` reads the session userId. `walletIdOf` returns the lowercased session address, or `'*'` if there is none.
- `createPhonebookController({phonebook}) → { list, add, update, remove, listBlocked, block, unblock }`. Contacts are scoped by userId only. Blocked entries are scoped by `(userId, walletId)`.
- The router applies `authenticate(['user'])` to all routes.

**policy** ([controller](../../core/src/http/controllers/policy.controller.ts), [routes](../../core/src/http/routes/policy.routes.ts))
- `createPolicyController(policy) → { get, put, getAcrossWallets, putAcrossWallets }`.
  - `get` → `{ policy: VisiblePolicy | null }`, keyed by (userId, session.address).
  - `put` → 200 or 422 with the `PolicySaveResult` body.
  - `getAcrossWallets` → `{ limits: AcrossWalletLimits | null }`, keyed by userId.
  - `putAcrossWallets` → 200 or 422 with `AcrossWalletSaveResult`.
- Routes: user-only. `POST /policy/unlock {password}` calls `auth.unlockPolicy(token, password)` → `{ expiresAt }` (no-store). Both PUT routes additionally run `requirePolicyUnlock` (`auth.requirePolicyUnlock(session)`) → 423 `POLICY_PASSWORD_REQUIRED` unless the session unlocked within 5 minutes. PUT bodies are validated with `PolicyUpdateSchema` / `AcrossWalletLimitsUpdateSchema` (see §5.1). Details: [auth-and-sessions.md](auth-and-sessions.md).

**transaction_history** ([controller](../../core/src/http/controllers/transaction_history.controller.ts), [routes](../../core/src/http/routes/transaction_history.routes.ts))
- `TRANSACTION_HISTORY_DEFAULT_LIMIT = 50`, `TRANSACTION_HISTORY_MAX_LIMIT = 200`. `Digits = /^\d{1,16}$/ → Number`.
- `ListQuery = object({ sessionId?: /^[A-Za-z0-9_-]{1,128}$/, timestamp?: Digits, limit?: Digits.pipe(int 1..200) }).strict()`. Unknown keys such as `userId` → 400.
- `listTransactions` → `transactions.listForUser({userId, sessionId, timestamp, limit ?? 50})` → `{ transactions: TransactionRecord[] }`.
- `listApprovals` (`GET /chat/transactions/approvals`, strict empty query): `listRecordedApprovals(userId, address, chainId)` gives (token, spender) pairs from this app's confirmed history; for each, in batches of 8, reads `allowance`, `symbol`, `decimals` from `getPublicClient(chainId)` (the MCP read-chain client) with `Promise.allSettled`. Returns `{ approvals[{token, spender, chainId, allowance|null, symbol|null, decimals|null}], account, chainId }`. The account and chain come from the session, not the query.

**transaction_visualization** ([routes](../../core/src/http/routes/transaction_visualization.routes.ts), repo [transaction-visualization.repository.ts](../../core/src/repositories/transaction-visualization.repository.ts))
- `GET /chat/transactions/stats/month?year&month&tz` (strict query; `tz` an IANA zone, default `UTC`, invalid → 400 `INVALID_TIMEZONE`): `visualization.month(userId, year, month, tz, session.chainId)`; `Cache-Control: no-store`.
- `GET /chat/transactions/:ticketId/flow` (ticket id `/^[A-Za-z0-9._:-]{1,128}$/`): `visualization.flow(userId, ticketId)` or 404 `TRANSACTION_NOT_FOUND`. Both are scoped to the session user. This router is mounted before the history router so `/stats/month` is not captured by another pattern.

**simulation** ([routes](../../core/src/http/routes/simulation.routes.ts))
- `GET /chat/simulations/:id`: looks up `transaction_attempts` by `simulation_id` and `user_id` with status in (`dry_run`, `approved`, `published`), loads the stored simulation, and answers only if `review.decision === 'approve'`. Otherwise 404 `SIMULATION_NOT_FOUND` (not the shared error shape: `{code, message}` only). Response: `{ simulationId, chainId, account, mode, warnings, status, reasonCode, simulation, exclusions[{stepIndex, reasonCode}], items[{position, ...transaction}] }`. Raw simulation data is never published before intent approval.

**autopay** ([routes](../../core/src/http/routes/autopay.routes.ts)): `user` actor only (an agent token is refused). Every response is `Cache-Control: no-store`. `AutopayError` codes map to HTTP via `STATUS` (e.g. `passphrase_invalid` 401, `passphrase_locked` 429, `rate_limited` 429, `chain_not_allowed` 403, `not_enabled` 409) and are emitted as upper-case codes through the shared error handler. Request bodies are strict; wei values are decimal strings. See [autopay.md](autopay.md).

**upload** ([controller](../../core/src/http/controllers/upload.controller.ts), [routes](../../core/src/http/routes/upload.routes.ts))
- `MAX_UPLOAD_BYTES = 10 MiB`. Routes: `GET /capacity?chatSessionId=` → `{ remaining }` (no-store); `DELETE /:uploadId?chatSessionId=` → 204 (release a pending file from a failed batch; a consumed file cannot be released); `POST /?chatSessionId=` runs `authenticate(['user'])` **before** `express.raw({ type: () => true, limit: 10 MiB })` (413 when over), then `upload`.
- `sniffFileType(data)` checks magic bytes: PNG, JPEG, WebP (`RIFF....WEBP`), GIF, PDF (`%PDF-`). The client `Content-Type` is ignored.
- `upload`: not a Buffer or empty → 400 `EMPTY_UPLOAD`; unknown type → 415 `UNSUPPORTED_MEDIA_TYPE`. When the server is wired with `assertChatOwner` (it is, in `server.ts`), `chatSessionId` is **required** and must be an owned chat uuid (400 `INVALID_CHAT_ID` / 404 `CHAT_NOT_FOUND`), and GIF/WebP are rejected with 415 (only PNG, JPEG, PDF are accepted for chat). Then `uploads.put(userId, mime, body, chatSessionId)` → 201 `{ uploadId, mimeType, size, expiresAt }`.

### 4.8 Services

**[cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts)**
- Types:
  - `RunStatus = 'running'|'stopping'|'completed'|'failed'|'cancelled'`. `FinalRunStatus = 'completed'|'failed'|'cancelled'`.
  - `RunView { runId, sessionId, status, startedAt, finishedAt|null, cancelReason|null }`. It never includes the owner or the controller.
  - `StopResult = {kind:'stopping', run} | {kind:'not_found'} | {kind:'finished', finalStatus} | {kind:'shutting_down'}`.
  - `RunRegistryOptions { now? }`. `DEFAULT_STOP_REASON = 'stopped by user'`.
  - Internal `RunEntry` = view fields + `userId` + `controller`.
- `class RunAlreadyActiveError extends Error { runId }`.
- `class RunRegistry`: `#runs: Map`, `#now`, `#shuttingDown`.
  - `start(userId, sessionId, runId = randomUUID()) → {runId, signal}`. Throws plain `Error` while shutting down. Throws `RunAlreadyActiveError` if the same (user, session) has a running/stopping run. Throws `Error` if the runId is already registered.
  - `stop(runId, userId, reason?) → StopResult`. Another owner's run → `not_found`. An inactive run → `finished`. Shutting down → `shutting_down`. Already stopping → `stopping` (no new abort). Otherwise sets `stopping`, sets `cancelReason`, and calls `controller.abort(reason)`.
  - `finish(runId, status)`: ignored for unknown or already-final runs. Sets status and `finishedAt`.
  - `get(runId, userId)`. `listActive(userId)`: active runs sorted oldest first.
  - `abortAll(reason='server shutting down') → number`: sets `#shuttingDown` and aborts every `running` run (status → `stopping`).
  - Private `#owned`. Internal helpers `isActive` and `view`.
- Finished runs are never evicted (stays in memory until restart).

**[phonebook.service.ts](../../core/src/http/services/phonebook.service.ts)**: `class PhonebookService`
- `list(userId)` → `listContacts`.
- `add` → `addContact`. False → 409 `CONTACT_EXISTS`. Then returns `getContact`.
- `update` → `updateContact`. False → 404 `CONTACT_NOT_FOUND`.
- `remove` → `deleteContact`. False → 404 `CONTACT_NOT_FOUND`.
- `listBlocked(userId, walletId)`, `block(userId, walletId, input)` (no error path).
- `unblock` → false → 404 `BLOCKED_CONTACT_NOT_FOUND`.
- All are synchronous app-DB calls in `core/src/phonebook/database.ts`.

**[policy.service.ts](../../core/src/http/services/policy.service.ts)**
- Types: `PolicyUpdate`, `AcrossWalletLimitsUpdate` (zod-inferred). `VisiblePolicy = Omit<UserConfigurables,'autopay'>`. `PolicySaveResult = {success:true, policy} | {success:false, reason, policyId}`. `AcrossWalletSaveResult` is analogous, with `limits`.
- `INITIAL_FIELDS`: supportedOperations, allowedChains, maximumTransactionAmounts, maximumPromptAmounts, maximumGasCosts, dailySpendingLimits, monthlySpendingLimits.
- Internal `class PolicyRejected(reason, policyId)` and `visible(policy)` (strips autopay).
- `createPolicyService(store, acrossStore)` returns:
  - `getAcrossWallets(userId)` → `acrossStore.get`.
  - `updateAcrossWallets(userId, input)`: re-parses with the schema. Inside `acrossStore.update(userId, current => …)`: merges `{version:'1', daily:[], monthly:[], ...current, ...changes}` → `parseAcrossWalletLimits` → `validateAcrossWalletLimits`. Failure → `PolicyRejected(reason, policyId ?? 0)`. A `PolicyConfigError` → `PolicyRejected(issues.join('; '), 19)`. `PolicyRejected` becomes `{success:false,…}`. Other errors are rethrown.
  - `get(userId, walletId)` → `visible(store.get(...))` or null.
  - `update(userId, walletId, input)`: re-parses. Inside `store.update`: with no current row, every `INITIAL_FIELDS` entry must be present (otherwise rejected with id 19). Merges `{...current, ...changes, version:'1', autopay:{enabled:false, maximumTransactionAmount:'0'}}` → `parseUserConfigurables` (a `PolicyConfigError` → 19) → `validatePolicyLimits`. Returns `{success:true, policy: visible(saved)}`.
- `type PolicyService = ReturnType<typeof createPolicyService>`.

**[upload-store.ts](../../core/src/http/services/upload-store.ts)**
- Constants: `MAX_PROMPT_ATTACHMENTS = 4`, `MAX_SESSION_ATTACHMENTS = 10`, `MAX_PROMPT_ATTACHMENT_BYTES = 10 MiB` (combined per prompt).
- `UploadStoreOptions { ttlMs = 15 min, maxPerSession = 10, maxPerUser = 10, maxTotalBytes = 200 MiB, now }`. In memory only (lost on restart); each upload has an unref'd expiry timer.
- `class UploadStore`:
  - `put(userId, mime, data, chatSessionId?)`: sweeps; user already holds `maxPerUser` pending → 429 `TOO_MANY_UPLOADS`; total bytes cap → 503 `UPLOAD_CAPACITY`; chat already used `maxPerSession` → 429 `SESSION_ATTACHMENT_LIMIT`. A failed insert consumes no quota.
  - `remaining(chatSessionId)`: `maxPerSession − count`. Consumed attachments still count toward the chat's limit; only discard/expiry of a pending file releases it.
  - `discard(uploadId, userId, chatSessionId)`: owner-and-chat-matched release.
  - `take` / `takeMany(ids, userId, chatSessionId, maxBytes)`: one-shot. More than 4 ids → 400 `TOO_MANY_ATTACHMENTS`; duplicate, unknown, another user's, another chat's or expired → 404 `UPLOAD_NOT_FOUND`; combined size over the cap → 413 `ATTACHMENTS_TOO_LARGE`. All validated before any is removed.

### 4.9 WebSocket

**[protocol.ts](../../core/src/http/ws/protocol.ts)**
- `WS_PATH = '/ws'`.
- `CLOSE = { GOING_AWAY: 1001, POLICY_VIOLATION: 1008, UNAUTHORIZED: 4401, SESSION_ENDED: 4410 }`.
- `ClientEnvelope = strictObject({ id: string 1..64, type: string 1..64, payload?: unknown })`.
- `AuthPayload = strictObject({ token: string 1..256 })`.
- `ServerMessage` = `auth.ok` | `ticket.update` | `ticket.unsubscribed` | `error` | `ChatServerMessage`. `ChatServerMessage` = `ChatOutbound & {replyTo}` | `chat.created` | `chat.renamed` | `chat.list.result` | `chat.history.result` | `chat.cancelled` | `chat.seed_review.result` | `chat.settings.result` | `chat.trace.snapshot` / `chat.trace` / `chat.trace.unsubscribed` | `chat.workflow.update` / `chat.workflow.unsubscribed`. Also `stats.month.update` / `stats.month.unsubscribed` and `ticket.submitted`. Fields are listed in §5.2.

**[connection.ts](../../core/src/http/ws/connection.ts)**
- Constants: `MAX_BUFFERED_BYTES = 1 MiB`, `RATE_WINDOW_MS = 10 000`, `RATE_MAX_MESSAGES = 30`.
- `class Connection`:
  - Fields: `id` (UUID), `logger` (child with `connId`), `isAlive`, `ws`.
  - Getters `token`, `session`.
  - `setSession(token, session)` stores both and sets a timer that closes the socket with 4401 `'session expired'` at `expiresAt`.
  - `allowMessage()`: fixed-window counter, at most 30 messages per 10 s.
  - `send(msg)`: no-op unless the socket is OPEN. If `bufferedAmount > 1 MiB` → logs a warning and closes 1008 `'client too slow'`. Otherwise `ws.send(JSON.stringify(msg))`.
  - `close(code, reason)`: no-op if already closing or closed.
  - `addSubscription(key, stop)` returns false if the key exists. `removeSubscription(key)` calls `stop` and returns whether one existed. `hasSubscription(key)`. `subscriptionCount(prefix='')`.
  - `dispose()`: clears the expiry timer and calls every subscription's stop.

**[dispatcher.ts](../../core/src/http/ws/dispatcher.ts)**
- `HandlerContext<P> { conn, session (re-verified for this message), payload, messageId }`.
- `MessageHandler<S> { type, allowed: Actor[], schema: S, handle(ctx) }`.
- `defineHandler(h)` is a type-erasing cast.
- `DispatcherDeps { auth, sockets, handlers }`. `FATAL_AUTH_CODES = {TOKEN_INVALID, TOKEN_EXPIRED}`.
- `class Dispatcher`:
  - constructor: throws if a handler uses the reserved type `'auth'` or a type is duplicated.
  - `dispatch(conn, data, isBinary)`:
    1. A binary frame → close 1008.
    2. Rate limit exceeded → `error RATE_LIMITED` (no `replyTo`).
    3. JSON parse + `ClientEnvelope` failure → `error INVALID_MESSAGE` (no `replyTo`).
    4. `type==='auth'` → `#authenticateConnection`.
    5. No token on the connection → `error NOT_AUTHENTICATED` (with `replyTo`), then close 4401.
    6. Unknown type → `error UNKNOWN_TYPE`.
    7. `auth.authenticate(token, handler.allowed)`, then `handler.schema.parse(payload ?? {})`, then `await handler.handle(...)`.
    8. Any throw → `#fail`.
  - `#authenticateConnection`: if the connection already has a session → `error ALREADY_AUTHENTICATED` (non-fatal). Otherwise `AuthPayload.parse`, `auth.authenticate(token, ['user'])`, `conn.setSession`, `sockets.add(authSessionId, ws)`, and send `auth.ok {replyTo, expiresAt, address, chainId}`. The token is authenticated again, with the handler's `allowed` actors, on **every** later message.
  - `#fail`: `toErrorResponse`. Logs when status ≥ 500. Sends `error {replyTo, code, message, issues?}`. Closes 4401 when the error is an `AuthError` and either its code is `TOKEN_INVALID`/`TOKEN_EXPIRED` or the message type was `auth`.
- `rawToString(data)` (internal): Buffer, Buffer[] or ArrayBuffer → UTF-8.

**[session-sockets.ts](../../core/src/http/ws/session-sockets.ts)**: `class SessionSockets` holds `Map<sessionId, Set<WebSocket>>`.
- `add(sessionId, ws)`.
- `remove(sessionId, ws)` deletes the set when it becomes empty.
- `closeSession(sessionId, code, reason)` iterates over a copy and calls `ws.close` on each.

**[ws-server.ts](../../core/src/http/ws/ws-server.ts)**
- Constants: `AUTH_TIMEOUT_MS = 5000`, `HEARTBEAT_MS = 30 000`, `CLOSE_GRACE_MS = 3000`.
- `WebSocketDeps { auth, sockets, logger, allowedOrigins, maxPayload, handlers }`. `WebSocketHandle { close(): Promise<void> }`.
- `attachWebSocket(server, deps)`:
  - Creates `WebSocketServer({noServer:true, maxPayload, perMessageDeflate:false})`.
  - On `upgrade`: a path other than `/ws` → raw `HTTP/1.1 404`. An `Origin` header present and not in `allowedOrigins` → 403 (requests without an Origin are allowed). Otherwise `handleUpgrade`.
  - On `connection`: new `Connection`. The auth timer closes 4401 `'auth timeout'` if there is no session after 5 s. `pong` sets `isAlive`. `message` → `dispatcher.dispatch` (a crash is logged). `close` → clear the timer, `conn.dispose()`, remove from the set, `sockets.remove`.
  - Heartbeat interval (unref'd): a connection that is not alive is `terminate()`d. Otherwise `isAlive = false` and `ping()`.
  - `close()`: removes the upgrade listener, stops the heartbeat, closes every connection with 1001. Polls every 50 ms for up to 3 s, then terminates the rest, then `wss.close()`.
- `rejectUpgrade(socket, status, text)` (internal): writes a raw HTTP response and ends the socket.

**[handlers/chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts)**: `chatHandlers(chat, {maxTextChars}, autopay?: AutopayArmer, execution?) → MessageHandler[]`. All handlers allow `['user']`. `ChatId = z.uuid()`. Schemas and replies are in §5.2.
- `chat.send` forwards each `ChatOutbound` with `replyTo` added, and passes `session.address` and `session.chainId` (the SIWE-verified wallet and chain) to `ChatService.send`, with `uploadIds` (`uploadId` is accepted as a one-element alias; both together are rejected), the validated execution mode and `workflowReply`.
- **Autopay opt-in** (in the handler, before `ChatService.send`): `executionMode: 'wallet' | 'autopay'` (default `wallet`) and `autopaySessionId` (`/^aps_[A-Za-z0-9_-]{43}$/`) sit beside `text`, never inside it. For `autopay`: missing id → 400 `AUTOPAY_SESSION_REQUIRED`; Autopay not configured → 503 `AUTOPAY_DISABLED`; `autopay.arm(userId, sessionId)` failure → 401 `AUTOPAY_SESSION_INVALID`; session chain ≠ `session.chainId` → 400 `AUTOPAY_CHAIN_MISMATCH`. On success the runtime receives only `{ executionMode:'autopay', autopaySessionRef }` (the SHA-256 reference, never the `aps_` token). See [autopay.md](autopay.md).
- `chat.rename` (`title` trimmed 1..60) → `renameChatSession` (owner-checked UPDATE) → `chat.renamed`.
- `chat.seed_review {chatSessionId, turnId, approved}` → `ChatService.reviewSeedWords`: resolves the pending seed-word confirmation of that turn (owner and chat must match, otherwise 404 `SEED_REVIEW_NOT_FOUND`).
- `chat.workflow.subscribe/unsubscribe {chatSessionId}`: owner-checked subscription to the runtime's workflow updates (key `workflow:<chat>`, max 20 per socket → 429 `TOO_MANY_SUBSCRIPTIONS`). Replies and pushes `chat.workflow.update {chatSessionId, workflow|null}` (task text rehydrated).
- `chat.settings.get/set {advancedMode}` → `chatTrace.enabled/setEnabled(userId)` (column `users.advanced_mode_enabled`) → `chat.settings.result`.
- `chat.trace.subscribe {chatSessionId, turnId, after}`: owner-checked; pushes local trace events immediately and polls the DB every 300 ms for events written by the MCP child process (the orchestrator runs in another process). Max 20 per socket (this one throws a plain `Error`, so it surfaces as 500 `INTERNAL_ERROR`). If the turn published a ticket that is not terminal, it also watches that ticket and appends `execution` events. Replies `chat.trace.snapshot` (≤500 events after `after`).
  Trace labels/input/output are sent as stored, without placeholder rehydration, for snapshots, live pushes and ticket trace REST responses. In particular, `Model input summary` retains the sanitized references; it remains a shortened preview rather than the full model payload. Normal chat replies/history and transaction details retain their separate owner-visible rehydration behavior.
- `chat.cancel {chatSessionId, turnId?}` → `ChatService.cancel`.

**[handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts)**
- `MAX_TICKET_SUBSCRIPTIONS = 10`. `TicketPayload = strictObject({ ticketId: /^[A-Za-z0-9._:-]{1,128}$/ })`.
- `TicketHandlerDeps { service: Pick<ExecutionService,'getTicket'|'verifyStep'|'listSubmittedSteps'>, events: ExecutionEvents }`.
- `hostContextOf(session): HostContext` → `{ userId, walletId: session.address, sessionId: session.authSessionId, source: 'USER' }`. Also used by app.ts for `/execution`.
- `key(id) = 'ticket:'+id`.
- `createTicketHandlers(deps)` returns:
  - `ticket.subscribe`: `service.getTicket(id, hostContextOf(session))`. Not ok → `HttpError(STATUS_BY_CODE[code] ?? 400, code.toUpperCase())`, e.g. `TICKET_NOT_FOUND`. Already subscribed → sends a `ticket.update` with `replyTo` and the current state, without adding a second listener. At 10 subscriptions → 429 `TOO_MANY_SUBSCRIPTIONS`. Otherwise registers the subscription, `events.subscribe(ticketId, send)`, and sends the snapshot with `replyTo`. Each pushed update whose `ticket.status` is terminal (`isTerminal`) removes the subscription.
  - `ticket.unsubscribe`: `removeSubscription`, then always replies `ticket.unsubscribed`.
  - `ticket.verify_step {ticketId, stepIndex}`: ownership via `getTicket`, then `service.verifyStep` (deduplicated per `ticketId#stepIndex` while in flight), then replies with `ticket.update`. This is how the frontend triggers receipt verification; `StepWatcher` also verifies in the background.
  - `ticket.watch_submitted`: subscribes (`submitted-steps`) to the user's ticket events and pushes `ticket.submitted {ticketId, steps[]}` deltas; replies with the full list from `listSubmittedSteps`.

**[handlers/stats.handlers.ts](../../core/src/http/ws/handlers/stats.handlers.ts)**: `stats.month.subscribe/unsubscribe {year, month, tz}`. Key `stats.month:<chainId>:<y>-<m>:<tz>`, max 12 per socket. Pushes `stats.month.update` whenever the user's ticket events change the serialized stats (chain taken from the session).

### 4.10 Chat

**[agent-runtime.ts](../../core/src/chat/agent-runtime.ts)**: types only. This is the port contract.

| Type | Fields / members |
|---|---|
| `PassedVerdict` | `'ALLOW' \| 'SUSPICIOUS'` |
| `PromptExecution` | `executionMode?: 'wallet' \| 'autopay'`, `autopaySessionRef?` (hash of the authorized session, never the secret token) |
| `WorkflowReply` | `{ workflowId, subtaskId, questionVersion }`: which planner question a reply answers |
| `ChatHost` | `PromptExecution` + `workflowReply?`, `userId`, `chatSessionId`, `turnId` (= RunRegistry id = firewall promptId), `firewall: {verdict, traceId}`, `walletAddress?` (SIWE wallet), `walletChainId?` (SIWE chain; tools must not use a model-supplied chain), `allowedChains?` (names + ids from the user policy plus the SIWE chain) |
| `ChatEvent` | `simulation_ready {simulationId}`, `ticket_ready {ticketId, executionMode?}`, `reviewing`, `planning`, `planned {steps}`, `step {index,total,state}`, `answering`, `resumed`, `trace {details}`, `previous_question_expired`. `trace` events are written to `chat_trace_events` (not forwarded as `chat.status`). Comments promise no prompt text, tool arguments or tool output |
| `ChatTurnOptions` | `signal: AbortSignal`, `onEvent(event)` (sync, this turn only) |
| `ChatTurnStatus` | `'completed' \| 'failed' \| 'waiting' \| 'cancelled'` |
| `ChatTurn` | `status`, `runId` (agent_runs.id; may span turns), `text` (sanitized, may contain placeholders) |
| `ChatHistoryMessage` | `role`, `content` (sanitized), `createdAt`, `turnId?`, `traceAvailable?` |
| `ChatScope` | `PromptExecution` + `userId`, `chatSessionId` |
| `ReferenceGate` | `resolveArgs(args \| null, scope) → {ok:true,args} \| {ok:false, code, message}`; `maskOutput(text, scope) → Promise<string>` |
| `WorkflowUpdate` | owner-only planned-workflow progress: `workflowId, activeSubtaskId?, questionVersion?, status, updatedAt, subtasks[{id, task, status}], ticketIds[], simulationIds[], executionMode` |
| `ChatAgentRuntime` | `handle`, `cancelWaiting`, `history`, optional `workflow(scope)` / `subscribeWorkflow(scope, listener)`, `close()` |
| `ChatAgentRuntimeDeps` | `runTimeoutMs?`, `execution?: { service: Pick<'getTicket'\|'reject'>, events }`, `logger`, `references?` |
| `CreateChatAgentRuntime` | `(deps) → Promise<ChatAgentRuntime>`; the module named by `CHAT_AGENT_MODULE` must export it as `createChatAgentRuntime` |

**[chat.service.ts](../../core/src/chat/chat.service.ts)**
- `ChatOutbound`: `chat.accepted {turnId, advancedMode}`; `chat.status {turnId, event: ChatEvent | {type:'firewall'|'extracting_document'}}`; `chat.warning {turnId, code:'INPUT_SUSPICIOUS', message}`; `chat.seed_review {turnId, seedWordCount}`; `chat.blocked {turnId, reasonCode, message}`; `chat.answer {turnId, runId, status, text}`; `chat.question {turnId, runId, text}`; `chat.error {turnId, code, message}`.
- `ChatLimits { maxTextChars, runTimeoutMs, maxRunsPerUser, maxPendingFirewall }`; `ChatSessionStore { create, assertOwner, list }`; `ChatSummary { chatSessionId, title|null, messageCount, createdAt, updatedAt }`, `TITLE_CHARS = 60`.
- `ChatServiceDeps { runtime, firewall: {run(input, onStage?, {seedReviewApproved?})}, uploads?, firewallReady, runs, vault: PlaceholderSource, sessions, logger, limits, policy?, trace? }`.
- `KNOWN_CHAIN_NAMES` and `resolveAllowedChains(allowedIds, customChains, defaultChainId)`: builds `allowedChains` from the user's saved policy (read per turn via `policy.get(userId, walletAddress)`; errors ignored) plus the SIWE chain.
- `displayChatText(text)`: strips the "Untrusted attachment evidence (JSON):" block from text shown to the user.
- `class ChatService`. State: `#pendingFirewall`, `#activeExtractions`, `#seedReviews` (turnId → pending confirmation).
  - `send(userId, chatSessionId, text, emit, walletAddress?, walletChainId?, upload?, execution?, workflowReply?)`: see §6.1. Throws **only before** `chat.accepted`: `CHAT_EMPTY` 400, `CHAT_NOT_FOUND` 404, `CHAT_TEXT_TOO_LONG` 413, `CHAT_TOO_MANY_RUNS` 429, `FIREWALL_UNAVAILABLE` 503, `CHAT_OVERLOADED` 503, `RunAlreadyActiveError` (→ `CHAT_BUSY` 409), or the shutdown `Error` from `runs.start`. After acceptance it emits exactly one terminal message and always calls `runs.finish`.
  - Attachments: `UploadStore.takeMany` (≤4, ≤10 MiB combined), at most 2 concurrent extractions (`DOCUMENT_BUSY` 503), 45 s deadline (`DOCUMENT_EXTRACTION_TIMEOUT` 422), `DOCUMENT_NO_TEXT` 422, combined text over `maxTextChars` → `DOCUMENT_TEXT_TOO_LONG` 413. Evidence is JSON `{pages, warnings}` and is firewall-checked separately with `source:'EXTERNAL'`.
  - Seed words: if the firewall returns `SEED_WORD_REVIEW_REQUIRED`, the turn emits `chat.seed_review` and waits up to 60 s for `chat.seed_review`. Approved → the firewall runs again with `seedReviewApproved:true`. Denied/timeout → `chat.blocked SEED_WORD_REVIEW_DENIED`.
  - `cancel(userId, chatSessionId, turnId?)`: `assertOwner`. With `turnId`: stops that run if it belongs to the chat. Without: `'nothing'` if a turn is active; otherwise takes the lock with a fresh id and calls `runtime.cancelWaiting`.
  - `list(userId, limit)`: custom `title` (rename) or rehydrated first message truncated to 59 chars + `…`; blocked replies counted.
  - `history(userId, chatSessionId, limit)`: `assertOwner`; rehydrated runtime messages plus **blocked replies stored in `chat_trace_events`** (which include the raw rejected user text, see §9).
  - `workflow` / `subscribeWorkflow`: owner-checked pass-through to the runtime.
  - `#emitAborted`: timeout → `chat.error CHAT_TIMEOUT` (`failed`); stop → `chat.answer {status:'cancelled', text:'Stopped.'}`.

**[chat-sessions.ts](../../core/src/chat/chat-sessions.ts)**: app DB SQL.
- `createChatSession(userId)`: `INSERT INTO agent_sessions` with a `randomUUID()` id.
- `assertChatOwner(chatSessionId, userId)`: missing row or mismatch (including NULL owner) → 404 `CHAT_NOT_FOUND`.
- `listChatSessions(userId, limit)`: includes `title`, first user message and count.
- `renameChatSession(chatSessionId, userId, title)`: owner-checked UPDATE (migration 36 `agent_sessions.title`).
- `recoverInterruptedRuns(now)`: steps of `running` runs **with `workflow_json IS NULL`** → `skipped`; those runs → `failed`, `error='interrupted'`. `waiting` runs and planned workflows are untouched.

**[chat-trace.ts](../../core/src/chat/chat-trace.ts)**: `chatTrace` (advanced mode). Each event is a row in `chat_trace_events` (`payload_json`; `input`/`output` cut to 4000 chars **except** the `reply`/"Request blocked" input, which is stored whole). `enabled/setEnabled` read/write `users.advanced_mode_enabled`; `start` only records when the user enabled it; `list` returns ≤500 events; in-process listeners push immediately. `blockedReplies` is recorded **regardless of advanced mode** (via `recordBlocked`) so blocked turns show in history. `onTicket`/`watchTicket` let `server.ts` append `execution` events while a ticket is live.

**[reference-gate.ts](../../core/src/chat/reference-gate.ts)** (full rules in [phonebook-and-references.md](phonebook-and-references.md))
- `ReferenceVault { findMappingsByName(scope, names); listMappings(filter) }`. The old `Resolver`/`findResolutions` path is gone: `resolve` is now an MCP tool, not a gate step.
- `TOKEN = /<([A-Za-z_]+?)([1-9]\d{0,8})>/g`; `KNOWN_REFERENCE` is the allow-pattern of vault placeholder names (`PlaceholderContactName`, `PlaceholderName`, `Placeholder_{Eth_name|Name|Contact_name|Phone_number|Email_id|Public_address|Unclassified_Value|Transaction_hash|Number}`, `Resolved…`); `MIN_MASK_LENGTH = 6`; `MAX_ROWS = 10 000`.
- `formatCalcArg(value)`: calculator number → plain decimal string (15 significant digits, no exponent).
- `createReferenceGate({vault})`:
  - `resolveArgs`: finds tokens in every string of the arguments; looks each known token up in the vault with `{userId, sessionId: chatSessionId}` for `source` USER **and** EXTERNAL. Unknown → `REFERENCE_NOT_FOUND`. A `contact_name` mapping → `CONTACT_NEEDS_RESOLUTION` (call `resolve` first). `person_name` → `NAME_NEEDS_INPUT`. `unclassified_value` → `UNCLASSIFIED_VALUE`. Otherwise tokens are replaced with the stored value.
  - `maskOutput`: value→placeholder map from `listMappings` (all sources, tag ≠ `number`), values ≥ 6 chars, longest first, case-insensitive; bare 40-hex addresses are also masked when 24-zero left-padded or standing alone.
- `withAutopayAccount(gate, {repository, enabled})` (autopay.reference-gate.ts) wraps the gate and adds the trusted execution account for autopay-armed scopes. See [autopay.md](autopay.md).

**[rehydrate.ts](../../core/src/chat/rehydrate.ts)**
- `PlaceholderSource { listMappings }`. `createRehydrator(vault, scope)` reads **all** mappings of this user and chat (USER and EXTERNAL source) once and substitutes `placeholder_name → placeholder_value` in `/<[A-Za-z_]+[1-9]\d*>/g`. Unknown names are left as is. Numbers are included (unlike masking).

### 4.11 Scripts

- **[chat-client.ts](../../core/scripts/chat-client.ts)**: top-level-await dev CLI.
  - Setup: `BASE` comes from `CHAT_CLIENT_URL`, or `http://${HTTP_HOST??127.0.0.1}:${HTTP_PORT??8787}`. The wallet key is `CHAT_CLIENT_KEY` or a random one. `--chat <id>` reuses a chat.
  - `post(path, body)`: JSON POST → `{status, data}`.
  - `login()`: signs up (201 or 409 accepted) with username `CHAT_CLIENT_USER` or `dev_<addr8>` and password `CHAT_CLIENT_PASSWORD` or a default. Then `/auth/login` → `/auth/nonce` → `createSiweMessage` (chainId = `chainIds[0]`) → `signMessage` → `/auth/siwe` (eoa). Returns the token.
  - `describe(m)`: formats server messages for display.
  - Main flow: opens `/ws`, sends `auth`, waits for `auth.ok`, then `chat.create` if needed. Each stdin line is sent as `chat.send` after the previous turn finishes. A turn finishes on `chat.answer|question|blocked|error|error`. Commands: `/cancel` → `chat.cancel`, `/history` → `chat.history {limit:20}`, `/quit` → close 1000.
  - `until(pred)` is a waiter-based promise helper.
- **[get-session-token.ts](../../core/scripts/get-session-token.ts)**: `BASE_URL = API_URL ?? http://127.0.0.1:8787`. Signs up a random `testuser_N` (409 tolerated), logs in, fetches a nonce, signs SIWE with a random key and an explicit `issuedAt`, and calls `/auth/siwe`. Prints only the token, or the full JSON with `--json`. Exits 1 on error.

## 5. Protocols & data formats

### 5.1 REST endpoints

All error bodies use the shape `{ code, message, requestId, issues? }` (see §7). "user" means a Bearer session token with actor `user`. Missing or invalid token → 401 (`WWW-Authenticate: Bearer`). Wrong actor → 403 `ACTOR_NOT_ALLOWED`. JSON bodies are limited to 32 KB (413 `entity.too.large`). Malformed JSON → 400 `entity.parse.failed`.

| Method | Path | Auth | Request (zod) | Success response | Errors |
|---|---|---|---|---|---|
| GET | `/health/live` | none | — | 200 `{status:'ok'}` | — |
| GET | `/health/ready` | none | — | 200 `{status:'ready', firewall:{worker, components}}` (no-store) | 503 `{status:'not_ready', firewall:{worker, components}}`, or `{…worker:'unreachable'}` on timeout (5 s) or error. Not the error shape |
| POST | `/auth/signup` | none | `SignupBody` strict: `username` trim 3..32 `[a-zA-Z0-9_.-]`, `password` 8..256 | 201 `{userId, username}` | 400 VALIDATION_FAILED, 409 USERNAME_TAKEN |
| POST | `/auth/login` | none | `LoginBody` strict: `username` 1..64, `password` 1..256 | 200 `{userId, username, loginToken, expiresAt, wallets[]}` (no-store) | 400, 401 CREDENTIALS_INVALID, 429 ACCOUNT_LOCKED |
| GET | `/auth/nonce` | none | — | 200 `{nonce, domain, chainIds}` (no-store) | — |
| POST | `/auth/siwe` | none (loginToken in body) | `WalletLoginBody` strict: `loginToken` 1..128, `message` 1..4096, `signature` `0x`hex ≤20000, `accountType` `eoa\|simple\|kernel` | 200 `{token, userId, expiresAt, address, chainId, accountType}` (no-store) | 400 VALIDATION_FAILED / MESSAGE_INVALID; 401 TOKEN_INVALID / TOKEN_EXPIRED / NONCE_INVALID / SIGNATURE_INVALID; 403 CHAIN_NOT_ALLOWED; 409 WALLET_TAKEN |
| GET | `/auth/me` | user or agent | — | 200 `{userId, address, chainId, accountType, expiresAt}` | 401, 403 |
| POST | `/auth/logout` | user | — | 204. Revokes the session's user and agent tokens and closes its sockets with 4410 | 401, 403 |
| POST | `/chat/uploads?chatSessionId=` | user | raw bytes (any Content-Type), ≤10 MiB; PNG/JPEG/PDF for chat | 201 `{uploadId, mimeType, size, expiresAt}` | 400 EMPTY_UPLOAD / INVALID_CHAT_ID, 404 CHAT_NOT_FOUND, 413 entity.too.large, 415 UNSUPPORTED_MEDIA_TYPE, 429 TOO_MANY_UPLOADS / SESSION_ATTACHMENT_LIMIT, 503 UPLOAD_CAPACITY |
| GET | `/chat/uploads/capacity?chatSessionId=` | user | — | 200 `{remaining}` (no-store) | 400, 404 |
| DELETE | `/chat/uploads/:uploadId?chatSessionId=` | user | — | 204 (idempotent; ignores unknown ids) | 400, 404 CHAT_NOT_FOUND |
| GET | `/chat/simulations/:id` | user | — | 200 reviewed simulation preview (§4.7) | 404 SIMULATION_NOT_FOUND |
| GET | `/phonebook/` | user | — | 200 `{contacts: PhonebookContact[]}` (`{name, address, createdAt, updatedAt}`) | 401 |
| POST | `/phonebook/add` | user | `contactSchema`: `name` trim 1..64, `address` (viem `isAddress`, lowercased) | 201 `{contact}` | 400, 409 CONTACT_EXISTS |
| PUT | `/phonebook/update` | user | `contactSchema` | 200 `{contact}` | 400, 404 CONTACT_NOT_FOUND |
| DELETE | `/phonebook/delete` | user | `deleteContactSchema`: `name` | 204 | 400, 404 CONTACT_NOT_FOUND |
| GET | `/phonebook/blocked` | user | — | 200 `{blocked: BlockedContactEntry[]}` (`{userId, walletId, blockedAddress, name}`) | 401 |
| POST | `/phonebook/blocked` | user | `blockContactSchema`: `blockedAddress`, `name?` trim ≤64 | 201 `{blocked}` | 400 |
| DELETE | `/phonebook/blocked` | user | `unblockContactSchema`: `blockedAddress` | 204 | 400, 404 BLOCKED_CONTACT_NOT_FOUND |
| POST | `/policy/unlock` | user | `{password: 1..256}` strict | 200 `{expiresAt}` (no-store; unlock lasts ≤5 min and ≤ the session) | 400, 401 CREDENTIALS_INVALID, 429 ACCOUNT_LOCKED |
| GET | `/policy/` | user | — | 200 `{policy: VisiblePolicy \| null}` for (userId, session wallet) | 401 |
| PUT | `/policy/` | user + policy unlock | `PolicyUpdateSchema` (strict, all optional): `supportedOperations[]` (min 1), `allowedChains[]` (min 1), `maximumTransactionAmounts[]`, `maximumPromptAmounts[]`, `maximumGasCosts[] {chainId, amount}`, `dailySpendingLimits[]`, `monthlySpendingLimits[]`. AssetLimit = `{chainId, asset:'native'\|0xaddr, amount: uint string}`. `autopay`/`version` rejected | 200 `{success:true, policy}` | 400 VALIDATION_FAILED; 423 POLICY_PASSWORD_REQUIRED; 422 `{success:false, reason, policyId}` (19 = missing initial fields or parse error; others from the validator) |
| GET | `/policy/across-wallets` | user | — | 200 `{limits: AcrossWalletLimits \| null}` | 401 |
| PUT | `/policy/across-wallets` | user + policy unlock | `AcrossWalletLimitsUpdateSchema` (strict, optional): `dailyTransLimitAcrossWallets[]`, `monthlyTransLimitAcrossWallets[]` (AssetLimit) | 200 `{success:true, limits}` | 400; 423; 422 `{success:false, reason, policyId}` |
| GET | `/chat/runs/active` | user | — | 200 `{runs: RunView[]}` (no-store) | 401 |
| GET | `/chat/runs/:runId` | user | `runId` `/^[A-Za-z0-9_-]{1,64}$/` | 200 `RunView` (no-store) | 400, 404 RUN_NOT_FOUND |
| POST | `/chat/runs/:runId/stop` | user | `StopRunBody` strict: `reason?` trim 1..200. An empty body is allowed | 202 `{runId, status:'stopping'}` | 400, 404 RUN_NOT_FOUND, 409 RUN_ALREADY_FINISHED, 503 SERVER_SHUTTING_DOWN |
| DELETE | `/chat/sessions/:sessionId` | user | `sessionId` `/^[A-Za-z0-9_-]{1,128}$/`. Query `transactions?=true\|false` | 200 `{sessionId, includeTransactions, deleted:{messages, runs, steps, transactions: {tickets, ticketSteps, results, orchestratorRuns} \| null}}` | 400, 404 SESSION_NOT_FOUND, 409 SESSION_HAS_ACTIVE_RUN |
| GET | `/chat/transactions` | user | Query, strict: `sessionId?` (id regex), `timestamp?` (digits), `limit?` (1..200, default 50) | 200 `{transactions: TransactionRecord[]}`, newest first. Record: `{ticketId, sessionId, requestId, status, chainId, account{type,address}, intentHash, stepCount, executedSteps, reasonCode, createdAt, updatedAt, expiresAt, steps[{stepIndex, txHash, status, blockNumber, nonce, reasonCode, createdAt, updatedAt}]}` | 400, 401 |
| GET | `/chat/transactions/stats/month` | user | `year`, `month`, `tz?` | 200 monthly stats for the session chain (no-store) | 400, 401 |
| GET | `/chat/transactions/:ticketId/flow` | user | — | 200 flow graph (no-store) | 404 TRANSACTION_NOT_FOUND |
| GET | `/chat/transactions/approvals` | user | empty query | 200 `{approvals[], account, chainId}` (live allowance reads) | 400, 401 |
| GET / POST | `/autopay`, `/autopay/enable`, `/disable`, `/results`, `/results/:ticketId`, `/reveal/challenge`, `/reveal`, `/withdraw` | user | see [autopay.md](autopay.md) | no-store | 503 AUTOPAY_DISABLED (except `GET /autopay`), AutopayError codes |
| GET / POST | `/execution/tickets/:id`, `…/reject`, `…/steps/:n`, `…/steps/:n/{claim,authorize,release,recover}` | user (Bearer → `hostContextOf`) | Owned by the execution module (`createExecutionRequestHandler`; body ≤16 KiB, JSON only) | see [execution.md](execution.md) | 401 `unauthenticated` (execution's own `{ok:false, code, retryable, requestId}` shape) |
| * | anything else | — | — | — | 404 NOT_FOUND |

Example error:
```json
{ "code": "VALIDATION_FAILED", "message": "Request is invalid", "requestId": "3f0c…",
  "issues": [{ "path": "password", "message": "Too small: expected string to have >=8 characters" }] }
```

### 5.2 WebSocket protocol (`ws(s)://host:port/ws`)

**Connection rules**
- The upgrade must target `/ws`. Otherwise the response is 404.
- If an `Origin` header is sent it must be in `HTTP_ALLOWED_ORIGINS`. Otherwise 403.
- Only text frames are accepted. A binary frame closes the socket with 1008.
- Maximum frame size is `FIREWALL_MAX_MESSAGE_BYTES`, enforced by the `ws` library.
- At most 30 messages per 10 s.
- The client must send `auth` within 5 s. Otherwise the socket closes with 4401.
- The server pings every 30 s. A client that misses a pong is terminated.
- Close codes: 1001 server shutdown; 1008 binary frame or slow reader (>1 MiB buffered); 4401 auth timeout, not authenticated, invalid/expired token, or session expiry timer; 4410 logout.

Client → server envelope: `{ "id": string(1..64), "type": string(1..64), "payload"?: any }`, strict.

| Client type | Allowed actor | Payload schema (strict) | Server reply/replies |
|---|---|---|---|
| `auth` | token must be `user` | `{ token: string 1..256 }` | `auth.ok {replyTo, expiresAt, address, chainId}`. A second `auth` → `error ALREADY_AUTHENTICATED`. Token error → `error` + close 4401 |
| `chat.create` | user | `{}` | `chat.created {replyTo, chatSessionId}` |
| `chat.list` | user | `{ limit?: int 1..100 = 50 }` | `chat.list.result {replyTo, chats: ChatSummary[]}` |
| `chat.send` | user | `{ chatSessionId: uuid, text: string.trim() ≤CHAT_MAX_TEXT_CHARS (may be empty if an attachment is given), executionMode?: 'wallet'\|'autopay' = 'wallet', autopaySessionId?: /^aps_[A-Za-z0-9_-]{43}$/, uploadId?: uuid, uploadIds?: uuid[1..4] (not both), workflowReply?: {workflowId: uuid, subtaskId, questionVersion} }` | Before acceptance: `error`. After: `chat.accepted` → `chat.status{firewall}` → [`chat.warning`] → `chat.status{…agent events}`* → exactly one of `chat.answer` / `chat.question` / `chat.blocked` / `chat.error`. All carry `replyTo` = this message's id |
| `chat.rename` | user | `{ chatSessionId: uuid, title: trim 1..60 }` | `chat.renamed {replyTo}` or 404 `CHAT_NOT_FOUND` |
| `chat.seed_review` | user | `{ chatSessionId, turnId: uuid, approved: boolean }` | `chat.seed_review.result {replyTo, turnId}` or 404 `SEED_REVIEW_NOT_FOUND` |
| `chat.workflow.subscribe` / `unsubscribe` | user | `{ chatSessionId }` | `chat.workflow.update {replyTo, chatSessionId, workflow\|null}` then pushes; `chat.workflow.unsubscribed` |
| `chat.settings.get` / `set` | user | `{}` / `{ advancedMode: boolean }` | `chat.settings.result {replyTo, advancedMode}` |
| `chat.trace.subscribe` / `unsubscribe` | user | `{ chatSessionId, turnId: uuid, after?: int ≥0 }` / `{ turnId }` | `chat.trace.snapshot {replyTo, turnId, events[]}` then pushed `chat.trace {turnId, event}`; `chat.trace.unsubscribed` |
| `chat.history` | user | `{ chatSessionId: uuid, limit?: int 1..50 = 20 }` | `chat.history.result {replyTo, chatSessionId, messages: ChatHistoryMessage[]}` |
| `chat.cancel` | user | `{ chatSessionId: uuid, turnId?: uuid }` | `chat.cancelled {replyTo, chatSessionId, cancelled:'turn'\|'question'\|'nothing', text?}`. For `turn`, the original `chat.send` later ends with its own `chat.answer{status:'cancelled'}` |
| `ticket.subscribe` | user | `{ ticketId: /^[A-Za-z0-9._:-]{1,128}$/ }` | `ticket.update {replyTo, ticketId, update}` at once, then pushed `ticket.update {ticketId, update}` until a terminal status. Errors: `TICKET_NOT_FOUND` (missing or not owned), `TICKET_EXPIRED`, …, `TOO_MANY_SUBSCRIPTIONS` |
| `ticket.unsubscribe` | user | `{ ticketId }` | `ticket.unsubscribed {replyTo, ticketId}` (sent even if there was no subscription) |
| `ticket.verify_step` | user | `{ ticketId, stepIndex: safe int >0 }` | `ticket.update {replyTo,...}` after the chain check |
| `ticket.watch_submitted` | user | `{}` | `ticket.submitted {steps[]}` (full list), then deltas `{ticketId, steps[]}` |
| `stats.month.subscribe` / `unsubscribe` | user | `{ year 1970..9999, month 1..12, tz? = 'UTC' }` | `stats.month.update {replyTo?, stats}` pushes (max 12 subs); `stats.month.unsubscribed` |

| Server type | Fields | When |
|---|---|---|
| `auth.ok` | `replyTo, expiresAt, address, chainId` | successful `auth` |
| `error` | `replyTo?` (absent for RATE_LIMITED / INVALID_MESSAGE), `code, message, issues?` | any dispatcher or handler failure, including chat errors before acceptance |
| `chat.created` | `replyTo, chatSessionId` | `chat.create` |
| `chat.list.result` | `replyTo, chats[{chatSessionId, title\|null, messageCount, createdAt, updatedAt}]` | `chat.list` |
| `chat.history.result` | `replyTo, chatSessionId, messages[{role, content (rehydrated), createdAt}]` | `chat.history` |
| `chat.cancelled` | `replyTo, chatSessionId, cancelled, text?` | `chat.cancel` |
| `chat.accepted` | `replyTo, turnId, advancedMode` | lock taken (turn id = RunRegistry run id usable with `/chat/runs/:runId`) |
| `chat.status` | `replyTo, turnId, event` where event ∈ `{type:'firewall'\|'extracting_document'}` ∪ `ChatEvent` (minus `trace`) | before extraction/firewall; each agent `onEvent` (incl. `simulation_ready`, `ticket_ready`, `reviewing`) |
| `chat.seed_review` | `replyTo, turnId, seedWordCount` | firewall flagged possible seed words; the client must answer with `chat.seed_review` within 60 s |
| `chat.warning` | `replyTo, turnId, code:'INPUT_SUSPICIOUS', message` | firewall verdict SUSPICIOUS |
| `chat.blocked` | `replyTo, turnId, reasonCode, message` | firewall BLOCK (or `blocked` / `sanitizedPrompt===null`) |
| `chat.answer` | `replyTo, turnId, runId\|null, status: completed\|failed\|cancelled, text` | agent finished, or stopped (`text:'Stopped.'`) |
| `chat.question` | `replyTo, turnId, runId, text` | agent returned `waiting` |
| `chat.error` | `replyTo, turnId, code, message` | error after acceptance (`CHAT_TIMEOUT`, `FIREWALL_UNAVAILABLE`, `INTERNAL_ERROR`, …) |
| `ticket.update` | `replyTo?, ticketId, update{ticket, steps, notice?{stepIndex, code:'tx_not_for_ticket', txHash}}` | subscribe snapshot and each change |
| `ticket.unsubscribed` | `replyTo, ticketId` | `ticket.unsubscribe` |
| `ticket.submitted` | `ticketId?, steps[{ticketId, stepIndex}]` | `ticket.watch_submitted` |
| `chat.renamed`, `chat.seed_review.result`, `chat.settings.result`, `chat.trace.*`, `chat.workflow.*`, `stats.month.*` | see the table above | replies and pushes of the matching client types |

Example exchange:
```json
→ {"id":"a1","type":"auth","payload":{"token":"<session token>"}}
← {"type":"auth.ok","replyTo":"a1","expiresAt":1763450000000,"address":"0xab…","chainId":11155111}
→ {"id":"s1","type":"chat.send","payload":{"chatSessionId":"2b0e…","text":"send 0.1 ETH to 0xd8dA…6045"}}
← {"type":"chat.accepted","turnId":"9c1…","replyTo":"s1"}
← {"type":"chat.status","turnId":"9c1…","event":{"type":"firewall"},"replyTo":"s1"}
← {"type":"chat.status","turnId":"9c1…","event":{"type":"planning"},"replyTo":"s1"}
← {"type":"chat.answer","turnId":"9c1…","runId":"run-…","status":"completed","text":"… 0xd8dA…6045 …","replyTo":"s1"}
```

### 5.3 Environment variables read by this module

| Variable | Default | Meaning |
|---|---|---|
| `HTTP_HOST` | `127.0.0.1` | listen host (loopback by default) |
| `HTTP_PORT` | `8787` | listen port (REST + WS) |
| `HTTP_ALLOWED_ORIGINS` | `''`, **required** by server.ts | comma-separated bare origins; CORS allow-list and WS `Origin` check |
| `HTTP_TRUST_PROXY` | `false` | Express `trust proxy` = 1 |
| `AUTH_SIWE_DOMAIN` / `AUTH_CHAIN_IDS` / `AUTH_RPC_URL` | **required** | SIWE domain, sign-in chains, RPC for smart-account signature verification |
| `AUTH_SESSION_TTL_MS` | 12 h (max 7 d) | session token TTL (`Auth` class default would be 15 min) |
| `AUTH_MAX_FAILED_LOGINS` | 3 | read from `process.env` in server.ts |
| `AUTH_LOCKOUT_MINUTES` | 15 | read from `process.env` in server.ts |
| `CHAT_AGENT_MODULE` | `../agents/openai-sdk/src/minimal/chat-runtime.ts` (relative to core/) | agent runtime module (`http:planned` script selects the planned one) |
| `CHAT_MAX_TEXT_CHARS` | 8000 (max 60 000) | `chat.send` text limit (also bounds text + attachment evidence) |
| `CHAT_RUN_TIMEOUT_MS` | 300 000 | per-turn timeout → `CHAT_TIMEOUT` |
| `CHAT_MAX_RUNS_PER_USER` | 2 (max 20) | concurrent turns per user |
| `CHAT_MAX_PENDING_FIREWALL` | 8 (max 100) | concurrent firewall checks → `CHAT_OVERLOADED` |
| `FIREWALL_MAX_MESSAGE_BYTES` | 4 MiB | WS `maxPayload` |
| `EXECUTION_TICKET_TTL_MS` | 900 000 | how long a ticket may wait to be sent (applies to `authorize`/`claim`; see execution.md) |
| `AUTOPAY_*` | see [autopay.md](autopay.md) | Autopay master key backend, TTLs, ceilings |
| `LOG_LEVEL`, `LOG_PRETTY`, `LOG_DESTINATION` | `info`, `false`, `stderr` | logging |
| `RPC_URL_<chainId>` | unset | execution/Autopay RPCs |

Hard-coded (not configurable): JSON body 32 KB; `/execution` body 16 KiB; upload 10 MiB, 4 per prompt, 10 per chat and per user, 200 MiB total, TTL 15 min; WS 30 msgs/10 s, auth timeout 5 s, heartbeat 30 s, 1 MiB write backlog, 10 ticket / 20 workflow / 20 trace / 12 stats subscriptions per socket; seed review 60 s; extraction 45 s and 2 concurrent; policy unlock 5 min.

Config objects passed through from other modules (`config.execution`, `config.log`, firewall config) are documented by those modules; the full table is in [data-layer.md](data-layer.md) §5.3.

## 6. Interactions with other modules

### 6.1 Lifecycle of one `chat.send`

1. **Socket auth (once per socket).** `auth` → `Dispatcher#authenticateConnection` → `Auth.authenticate(token,['user'])` → `Connection.setSession` (expiry timer) → `SessionSockets.add`.
2. **Per message.** Rate check → `ClientEnvelope` → handler lookup → `Auth.authenticate(token, ['user'])` again, which catches logout and expiry. `schema.parse` (uuid; text trimmed, 1..max; strict, so no `userId` field is possible).
3. **Handler.** `chat.handlers` validates the execution mode (Autopay arming, §4.9) and calls `ChatService.send(session.userId, chatSessionId, text, emit, session.address, session.chainId, uploadIds, execution, workflowReply)`. Identity, wallet and chain come from the session only.
4. **Pre-accept checks.** These throw and become an `error` frame:
   - `sessions.assertOwner` (app DB `agent_sessions.user_id`)
   - text length
   - `runs.listActive(userId).length < maxRunsPerUser`
   - `firewallReady()`
   - `#pendingFirewall < maxPendingFirewall`
   - `RunRegistry.start(userId, chatSessionId, turnId)`, the per-chat lock (`CHAT_BUSY`)
5. **Accepted.** Emits `chat.accepted{turnId, advancedMode}`; the trace (if advanced mode is on) starts. `signal = AbortSignal.any([stopSignal, AbortSignal.timeout(runTimeoutMs)])`.
6. **Attachments** (if any). `takeMany`, extraction (≤2 concurrent, 45 s), evidence JSON size check.
6b. **Firewall** (core/src/firewall). Emits `chat.status{firewall}`, then `firewall.run({userId, sessionId: chatSessionId, prompt: text, source:'USER', promptId: turnId})`. The firewall stores placeholder mappings in the vault scoped to (user, chat). The call cannot be interrupted. If `signal.aborted` afterwards → `#emitAborted`. BLOCK / `blocked` / null sanitized prompt → `chat.blocked` (the raw text is never forwarded). SUSPICIOUS → `chat.warning`. A thrown `FirewallError` → `chat.error FIREWALL_UNAVAILABLE`. A seed-word verdict pauses for the user's `chat.seed_review`. Attachment evidence then gets its own `EXTERNAL` pass and is appended to the sanitized prompt after a `User request:` heading.
7. **Agent turn** (agents/openai-sdk via the `ChatAgentRuntime` port). `runtime.handle(sanitizedPrompt, {userId, chatSessionId, turnId, ...execution, workflowReply?, firewall:{verdict, traceId}, walletAddress, walletChainId, allowedChains}, {signal, onEvent})`. Each `ChatEvent` → `chat.status`. During the turn, each tool call goes through `ReferenceGate.resolveArgs` (vault `findMappingsByName` for USER and EXTERNAL rows → real value; contact/person/unclassified placeholders are refused until resolved through the `resolve` tool; for Autopay-armed scopes `withAutopayAccount` also forces `chainId` and `account` of the Autopay wallet on transaction steps). Tool output goes through `ReferenceGate.maskOutput` (real values → the placeholders the model already knows). The model only ever sees placeholders.
8. **Reply.** `cancelled` → `#emitAborted` (`chat.answer 'Stopped.'`, or `chat.error CHAT_TIMEOUT` on timeout). Otherwise `createRehydrator(vault, {userId, chatSessionId})` reads the vault once. `waiting` → `chat.question(rehydrated)`. `completed`/`failed` → `chat.answer(rehydrated)`. Rehydration happens only on the way to the owner's socket. Logs, the DB and the model keep placeholders.
9. **Finish.** `runs.finish(turnId, completed|failed|cancelled)` releases the lock.
10. **History.** The agent runtime persists sanitized messages (its own DB tables, `agent_messages`/`agent_runs`). `chat.history` → `ChatService.history` → `assertOwner` → `runtime.history(chatSessionId, limit)` → rehydrated per message. `chat.list` titles are rehydrated the same way from `listChatSessions.firstMessage`.

### 6.2 Login

1. `POST /auth/signup` → `Auth.signUp` → `DbUserStore.create` (core/src/users).
2. `POST /auth/login` → `Auth.logIn` → `DbUserStore.findByUsername` + scrypt → `loginToken`, wallets.
3. `GET /auth/nonce` → `Auth.createNonce`.
4. Client builds the SIWE message (domain/chainIds from step 3), signs it, then `POST /auth/siwe` → `Auth.signIn` → `verifySiweMessage` (viem, may call `AUTH_RPC_URL`) → `DbUserStore.linkWallet` → session token.
5. Client opens `/ws` and sends `auth`. REST calls use `Authorization: Bearer <token>`.
6. `POST /auth/logout` → `Auth.revoke` → `SessionSockets.closeSession(…, 4410)`.

### 6.3 Stop / cancel

- REST `POST /chat/runs/:turnId/stop` → `RunRegistry.stop` → `AbortController.abort(reason)`. The agent winds down (the MCP SDK forwards the reason in `notifications/cancelled`, per a registry comment), then `ChatService` emits `chat.answer{cancelled}` and calls `finish`.
- WS `chat.cancel` → `ChatService.cancel`. An active turn → same as above. Otherwise `runtime.cancelWaiting(scope)` under a temporary lock.
- Shutdown → `RunRegistry.abortAll` before sockets close.

### 6.4 Execution tickets

- `ticket.subscribe` → `ExecutionService.getTicket(id, hostContextOf(session))` (core/src/execution) → `ExecutionEvents.subscribe(id, cb)`. Changes come from service calls and the background `StepWatcher`. Each change → `ticket.update`. The subscription ends on a terminal status, on unsubscribe, or on socket close (`Connection.dispose`).
- Claim / authorize / submit step / recover / release / reject: HTTP `/execution/*` → `createExecutionRequestHandler` with the same Bearer session. Autopay tickets are executed in-process by `AutopayExecutor`, not through these routes.

### 6.5 Startup / shutdown

See §4.2. Recovery before serving: `recoverInterruptedRuns` marks `agent_runs` cut off by the last shutdown as failed. The firewall model loads after listening. Until it is ready, `/health/ready` returns 503 and `chat.send` returns 503 `FIREWALL_UNAVAILABLE`.

## 7. Error model

- **Classes:** `AuthError(code)` (auth.ts), `HttpError(status, code, message?)` (errors.ts), `RunAlreadyActiveError(runId)` (registry). The module also maps `FirewallError` (firewall module), `ZodError`, and body-parser errors. `PolicyRejected` is internal and becomes a 422 result body.
- **Mapping:** `toErrorResponse` (§4.4) is shared by the REST `errorHandler` and the WS `Dispatcher#fail` and by `ChatService` (for `chat.error`). Unknown errors → 500 `INTERNAL_ERROR` with no details; the full error is logged server-side when status ≥ 500.
- **REST body:** `{ code, message, requestId, issues? }`. On 401 the response also carries `WWW-Authenticate: Bearer`. Exceptions to the shape: `/health/ready` 503 (status body), policy PUT 422 (`{success:false, reason, policyId}`), and `/execution/*` (execution's own `{ok, code, retryable}`).
- **WS error frame:** `{ type:'error', replyTo?, code, message, issues? }`. The status number is not sent. After a `chat.send` is accepted, errors arrive as `chat.error {turnId, code, message}` instead.
- **Fatal WS errors (close 4401):** not authenticated; `TOKEN_INVALID` / `TOKEN_EXPIRED` on any message; any `AuthError` on an `auth` message (including `ACTOR_NOT_ALLOWED` for agent tokens).

| Code | Status | Source |
|---|---|---|
| VALIDATION_FAILED | 400 | ZodError (REST bodies/params/queries, WS payloads) |
| entity.parse.failed / entity.too.large | 400 / 413 | body-parser (`type` used as code) |
| MESSAGE_INVALID | 400 | Auth |
| TOKEN_INVALID, TOKEN_EXPIRED, NONCE_INVALID, SIGNATURE_INVALID, CREDENTIALS_INVALID | 401 | Auth |
| CHAIN_NOT_ALLOWED, ACTOR_NOT_ALLOWED | 403 | Auth |
| NOT_FOUND, RUN_NOT_FOUND, SESSION_NOT_FOUND, CHAT_NOT_FOUND, CONTACT_NOT_FOUND, BLOCKED_CONTACT_NOT_FOUND, UPLOAD_NOT_FOUND, TICKET_NOT_FOUND | 404 | routes/services |
| USERNAME_TAKEN, WALLET_TAKEN, CONTACT_EXISTS, RUN_ALREADY_FINISHED, SESSION_HAS_ACTIVE_RUN, CHAT_BUSY | 409 | various |
| TICKET_EXPIRED, other ticket codes | per `STATUS_BY_CODE` (410/409/422/400) | ticket.subscribe |
| CHAT_TEXT_TOO_LONG | 413 | ChatService |
| EMPTY_UPLOAD / UNSUPPORTED_MEDIA_TYPE | 400 / 415 | upload |
| POLICY_PASSWORD_REQUIRED | 423 | Auth (`requirePolicyUnlock`) |
| ACCOUNT_LOCKED, CHAT_TOO_MANY_RUNS, TOO_MANY_UPLOADS, SESSION_ATTACHMENT_LIMIT, TOO_MANY_SUBSCRIPTIONS | 429 | various |
| AUTOPAY_SESSION_REQUIRED, AUTOPAY_CHAIN_MISMATCH, CHAT_EMPTY, TOO_MANY_ATTACHMENTS, INVALID_CHAT_ID, INVALID_TIMEZONE | 400 | handlers/services |
| AUTOPAY_SESSION_INVALID | 401 | chat.send arming |
| DOCUMENT_NO_TEXT, DOCUMENT_EXTRACTION_TIMEOUT | 422 | ChatService |
| DOCUMENT_TEXT_TOO_LONG, ATTACHMENTS_TOO_LARGE | 413 | ChatService / UploadStore |
| SEED_REVIEW_NOT_FOUND, SIMULATION_NOT_FOUND, TRANSACTION_NOT_FOUND | 404 | services/routes |
| INTERNAL_ERROR | 500 | fallback |
| FIREWALL_UNAVAILABLE, CHAT_OVERLOADED, SERVER_SHUTTING_DOWN, UPLOAD_CAPACITY, UPLOADS_UNAVAILABLE, DOCUMENT_BUSY, AUTOPAY_DISABLED, CHAT_SCOPE_UNAVAILABLE | 503 | various |
| RATE_LIMITED, INVALID_MESSAGE, NOT_AUTHENTICATED, UNKNOWN_TYPE, ALREADY_AUTHENTICATED | (WS only) | Dispatcher |
| CHAT_TIMEOUT | (`chat.error` only) | ChatService |
| REFERENCE_NOT_FOUND, CONTACT_NEEDS_RESOLUTION, NAME_NEEDS_INPUT, UNCLASSIFIED_VALUE, AUTOPAY_SESSION_INVALID | returned to the model, not to the client | ReferenceGate / withAutopayAccount |

## 8. Tests

| Test file | Verifies |
|---|---|
| [test/auth.test.ts](../../core/test/auth.test.ts) | Real `Auth` with an offline EOA: session + `toResolutionContext`; nonce single-use; wrong signer, domain and chain; agent token limits and revoke cascade; `withAuth`; token expiry; sign-up/login/duplicates; login token single-use and expiry; multi-wallet linking and `WALLET_TAKEN`; lockout/unlock/reset; default limit 3 |
| [test/http/routes/_helpers.ts](../../core/test/http/routes/_helpers.ts) | Shared fake `Auth` (two tokens), silent logger, `serve()` that mounts a router with requestId/json/notFound/errorHandler |
| [test/http/routes/auth.routes.test.ts](../../core/test/http/routes/auth.routes.test.ts) | signup 201/400, login token, nonce payload, non-hex signature 400, `/me` 401/agent 200, logout actor rule and 204 revoke |
| [test/http/routes/cancel_prompt.routes.test.ts](../../core/test/http/routes/cancel_prompt.routes.test.ts) | `/active`, `/:runId` 200/404, stop 202/409, unknown body field 400, no token 401 (stub registry) |
| [test/http/routes/delete_chat_history.routes.test.ts](../../core/test/http/routes/delete_chat_history.routes.test.ts) | 200 counts, `?transactions=true`, `=yes` 400, active run 409, missing 404, 401 (stubs) |
| [test/http/routes/health.routes.test.ts](../../core/test/http/routes/health.routes.test.ts) | `/live` ok; `/ready` 200 vs 503 by worker state |
| [test/http/routes/phonebook.routes.test.ts](../../core/test/http/routes/phonebook.routes.test.ts) | add/list/update/delete, block/list/unblock, address validation 400, 401 (stub service) |
| [test/http/routes/policy.routes.test.ts](../../core/test/http/routes/policy.routes.test.ts) | GET policy/across-wallets shapes; PUT `{}` accepts 200 or 400; 401 |
| [test/http/routes/transaction_history.routes.test.ts](../../core/test/http/routes/transaction_history.routes.test.ts) | default limit 50, userId from login, filters passed through, limit 500 → 400, unknown `userId` param → 400, 401 |
| [test/http/routes/upload.routes.test.ts](../../core/test/http/routes/upload.routes.test.ts) | PNG/PDF 201, unknown bytes 415, empty 400, 401 |
| [test/unit/chat/chat.service.test.ts](../../core/test/unit/chat/chat.service.test.ts) | ALLOW/SUSPICIOUS/BLOCK flows and message order; agent sees only the sanitized prompt; rehydrated answer/question; CHAT_NOT_FOUND; CHAT_BUSY; CHAT_TOO_MANY_RUNS; firewall not ready/crash; stop during firewall; timeout; text limit; list titles; history ownership; cancel turn/question/nothing |
| [test/unit/chat/chat-sessions.test.ts](../../core/test/unit/chat/chat-sessions.test.ts) | Real encrypted DB: ownership, listing order/first message/count, NULL-owner sessions unreachable, `recoverInterruptedRuns` (idempotent), migration 22 columns and BLOCK CHECK constraint |
| [test/unit/chat/reference-gate.test.ts](../../core/test/unit/chat/reference-gate.test.ts) | Real vault: placeholder→value with `tool_resolutions` rows (vault_direct, ens), idempotency, `<ResolvedN>` refs, cross-user isolation, unresolvable contact/unknown placeholder, passthrough, output masking, rehydrator |
| [test/unit/http/cancel_prompt.test.ts](../../core/test/unit/http/cancel_prompt.test.ts) | `RunRegistry` semantics (start/stop/default reason/ownership/finish/one-per-chat/abortAll) and `/chat/runs` over real HTTP, including the 503 during shutdown |
| [test/unit/http/delete_chat_history.test.ts](../../core/test/unit/http/delete_chat_history.test.ts) | `chatHistoryRepository.deleteSession` on a real DB (scoping, transactions option, rollback) and the DELETE route end to end |
| [test/unit/http/policy.test.ts](../../core/test/unit/http/policy.test.ts) | Policy routes with the real service and stores: auth, across-wallet sharing and isolation, 422 reasons/policyIds, initial completeness, per-wallet policies, autopay rejected, and the policy-engine adapter reading saved policies |
| [test/unit/http/ticket-ws.test.ts](../../core/test/unit/http/ticket-ws.test.ts) | Real Auth and execution runtime: subscribe requires auth, snapshot + pushes until terminal, foreign ticket = TICKET_NOT_FOUND, notice, unsubscribe and close release, the subscription cap, validation, `/execution` via `createApp` Bearer auth |
| [test/unit/http/transaction_history.test.ts](../../core/test/unit/http/transaction_history.test.ts) | `transactionHistoryRepository.listForUser` filters, limit, isolation, empty steps; GET route 401, filters, `userId` rejected, bad input 400 |
| [test/unit/http/ws-chat.test.ts](../../core/test/unit/http/ws-chat.test.ts) | Real WS server + dispatcher + chat handlers: auth → create → send message order, list, schema rejections (uuid, length, extra key), foreign chat CHAT_NOT_FOUND, send before auth → 4401 |

Added since the table above was written (not itemized): `test/http/routes/{transaction_visualization,simulation,autopay}.routes.test.ts`, `test/unit/http/stats-ws.test.ts`, `test/unit/chat/chat-trace.test.ts`, `test/unit/autopay/autopay.test.ts`, `test/unit/repositories/transaction-visualization.repository.test.ts`; `upload.routes.test.ts` and `ws-chat.test.ts` also cover the newer upload/WS behavior. There is no automated test for REST rate limiting (none exists) or for log redaction depth.

## 9. Trust boundary: what is enforced in code, outside the LLM

The model never receives, chooses or can override any of these. Each is enforced by the host before or after the agent runs.

| Control | Where |
|---|---|
| Who the caller is: bearer token → `Auth.authenticate`, re-checked on **every** REST call and **every** WS message; token revocation/expiry closes sockets | [authenticate.ts](../../core/src/http/middleware/authenticate.ts):12-17, [dispatcher.ts](../../core/src/http/ws/dispatcher.ts):449, [ws/connection.ts](../../core/src/http/ws/connection.ts):287 |
| `userId`, wallet address and chain id of a turn come from the verified session, never the payload (strict zod schemas have no such fields) | [chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts):100-110 |
| Chat/ticket/upload/workflow/trace ownership (`CHAT_NOT_FOUND` for both missing and foreign) | [chat-sessions.ts](../../core/src/chat/chat-sessions.ts):`assertChatOwner`, [upload-store.ts](../../core/src/http/services/upload-store.ts):`takeMany` |
| Input firewall runs first; BLOCK never falls back to raw text; fail-closed when the worker is down | [chat.service.ts](../../core/src/chat/chat.service.ts):290-346, [errors.ts](../../core/src/http/errors.ts):112 |
| Placeholder → value substitution only for the owner's chat scope, and contact/person/unclassified placeholders cannot become addresses without `resolve` | [reference-gate.ts](../../core/src/chat/reference-gate.ts):`resolveArgs` |
| Real values are restored only on the way to the owner's socket (`createRehydrator`) | [chat.service.ts](../../core/src/chat/chat.service.ts):`#rehydrator` |
| Execution mode is validated by the host: Autopay needs a live armed session of this user on the SIWE chain; the model only gets a hash reference | [chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts):84-95 |
| Policy writes need a recent password re-entry (`requirePolicyUnlock`); policy enforcement itself happens in core's orchestrator, not in the prompt | [policy.routes.ts](../../core/src/http/routes/policy.routes.ts):22-27 |
| The backend never signs for wallet-mode users: it only builds unsigned requests and verifies hashes the user's wallet produced. The sole exception is Autopay (see [autopay.md](autopay.md)) | [execution.md](execution.md) |
| Per-user run cap, per-chat lock, per-turn timeout, firewall queue cap, attachment/byte caps, WS message cap | [chat.service.ts](../../core/src/chat/chat.service.ts):203-216, [connection.ts](../../core/src/http/ws/connection.ts):254 |

## 10. Known issues / limitations / pending work

Verified against code on 2026-12-01. Severity is a rough triage for the separate security review.

**Abuse resistance and availability**

1. **No REST rate limiting at all.** No limiter is mounted in [app.ts](../../core/src/http/app.ts):54-138. `POST /auth/signup`, `/auth/login`, `/auth/nonce`, `/auth/siwe` are unauthenticated and each costs an scrypt hash or signature verification. The only brake is the per-**username** lockout (3 failures, 15 min), which also lets anyone lock a known victim's username (see auth-and-sessions.md). `HTTP_TRUST_PROXY` is only needed for `req.ip`, which nothing uses.
2. **WS limits are per connection only.** 30 messages / 10 s in [connection.ts](../../core/src/http/ws/connection.ts):253-303; there is no cap on sockets per IP or per user, and unauthenticated sockets live 5 s ([ws-server.ts](../../core/src/http/ws/ws-server.ts)). Each open `chat.trace.subscribe` runs a 300 ms DB poll ([chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts):185-193) with up to 20 per socket.
3. **`chat.trace.subscribe` limit throws a plain `Error`** (chat.handlers.ts:178), so a client sees `INTERNAL_ERROR` 500 instead of 429 `TOO_MANY_SUBSCRIPTIONS`.
4. **Resource bounds are in memory and per process.** `UploadStore` (200 MiB total), `RunRegistry` (finished runs never evicted, [cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts):73-74), seed reviews and trace listeners vanish on restart. `RunRegistry.start` throws a plain `Error` while shutting down → `INTERNAL_ERROR` (registry:91).
5. **Body limits.** Global JSON 32 KB ([app.ts](../../core/src/http/app.ts):99); `/execution` 16 KiB and JSON only; uploads 10 MiB; WS frame 4 MiB (`FIREWALL_MAX_MESSAGE_BYTES`, reused as the WS limit, unrelated to chat text limit 8000). `express.json` runs before `/chat/uploads`, so an upload with `Content-Type: application/json` goes through the JSON parser (32 KB cap, `req.body` is not a Buffer → 400) rather than the raw parser.

**Origin, CORS and authentication edges**

6. **CORS is an allow-list but non-browser clients are unrestricted.** `cors()` without `credentials`; WS checks `Origin` only when present (ws-server.ts:47-53), so a missing Origin passes and relies entirely on the bearer token. This is correct for token auth but means Origin is not a defense against non-browser clients. Origins are exact-match strings; `HTTP_ALLOWED_ORIGINS` empty prevents startup.
7. **Bearer tokens are stored in the app DB in clear.** `DbSessionStore.save` writes the raw token as the primary key of `auth_sessions` ([users/database.ts](../../core/src/users/database.ts):68-90; migration 26). Anything that can open the app DB (including the MCP child process, which shares the same encrypted file, and the `db:query` tool) can read live tokens of every user and impersonate them, including for `/autopay/*`. Autopay session tokens, by contrast, are stored only as SHA-256. Fix idea: store a hash of the token.
8. **Token reuse across channels.** The same bearer token authenticates REST, `/execution` and `/ws`; the WS `auth` message carries it in the frame (not the URL, so it stays out of access logs), but a leaked token is valid until `expiresAt` (default 12 h, max 7 d). No refresh, no device binding, no IP binding.
9. **WS auth edge cases.** A second `auth` on a connected socket answers `ALREADY_AUTHENTICATED` (non-fatal) and never switches identity; an `agent`-actor token cannot authenticate a socket (`['user']` only); a token that expires mid-socket closes it with 4401 via a timer (connection.ts:290-291); messages sent before `auth` close the socket (dispatcher.ts:435-440). `Auth.revoke` and logout close live sockets (4410) through `SessionSockets`. The in-memory pieces of `Auth` (nonces, login tokens, lockout counters, policy unlocks) are lost on restart, so a restart silently clears lockouts and policy unlocks.
10. **Ticket TTL is checked on every `authorizeWallet`, not only the first.** `EXECUTION_TICKET_TTL_MS` (default 15 min, counted from the stored simulation) is enforced in [execution.service.ts](../../core/src/execution/execution.service.ts):219 for each step, so later steps of a long ticket can fail with `ticket_expired`; hash reports and verification are still accepted after expiry, and only `awaiting_approval` tickets are marked `expired` by the sweep (`EXPIRABLE` in execution-ticket.ts). A ticket signed late is still the same bytes against a moved chain: the wallet pre-flight, not the TTL, is the guard.

**Idempotency and replay**

11. **`chat.send` has no idempotency key.** A client retry after an unknown delivery starts a new turn (the per-chat lock only blocks overlap). Execution routes are idempotent by claim/attempt id, and a repeated `ticket_ready` is not authorization to send (handover §10). `chat.seed_review`, `chat.cancel` are safe to repeat.
12. **`workflowReply` is optional and only partially validated at this layer.** Only shape is checked here; staleness is the runtime's job. An uncorrelated answer is simply treated as a new message.

**Logging and data exposure**

13. **pino redaction is shallow and name-based.** [logger.ts](../../core/src/logger/logger.ts):11-41 redacts `prompt`, `sanitized(_)prompt`, `placeholder_value`, `normalized_value`, `key`, `privateKey`, `secret`, `authMac`, `signature`, `wrappedDek`, `passphrase`, `autopaySessionId`, `sessionToken` at depth 0 and 1 only (`*.name`). An object nested deeper, or the same value under another key (`token`, `password`, `text`, `loginToken`, `address`), is not redacted. `{ err }` objects are logged on 5xx (their messages are not scrubbed). The request logger logs method/path/status only (no query, no body) and `ws authenticated` logs `authSessionId` (an id, not the token).
14. **What is actually logged:** user ids and chat ids (UUIDs), turn ids, firewall verdict, reason code, seed-word *count*, durations; `console.error` lines in MCP tools (`build_txn` and `build_smart_txn` log the input ETH amount and its wei value, `policy-engine.adapter` logs check names). `ORCHESTRATOR_LOG_RAW` writes real addresses and amounts but is refused when `NODE_ENV=production` (env.ts:170). Outside this area: `agents/openai-sdk/src/minimal/reviewer.ts`:200 `console.log("Intent reviewer result:", result)` dumps the reviewer result (handover §10 P1).
15. **Blocked messages are stored verbatim.** [chat.service.ts](../../core/src/chat/chat.service.ts):227-230 records the raw rejected text as `input` of a "Request blocked" trace row, never truncated ([chat-trace.ts](../../core/src/chat/chat-trace.ts):40), whether or not advanced mode is on; `ChatService.history` returns it to the owner (chat.service.ts:495-498). A message blocked for containing a secret or seed phrase is therefore persisted in `chat_trace_events` (encrypted DB, deleted with the chat by cascade) instead of being dropped.
16. **Attachment plaintext touches the OS temp dir.** [document-extraction.ts](../../core/src/chat/document-extraction.ts):89-99 writes the file to `mkdtemp(tmpdir()/chat-document-*)` (mode 0600, removed in `finally`) and runs `tesseract`/`pdftoppm`/`pdftotext` through `execFile` with a stripped environment and 15 s / 2 MiB limits. Bytes are outside SQLCipher while processed. 2 concurrent extractions max.
17. **Error message leakage is limited but not zero.** `toErrorResponse` maps unknown errors to a generic 500 and `FirewallError` to a generic 503 ([errors.ts](../../core/src/http/errors.ts):100-128). Exceptions: `HttpError` messages are sent as written (e.g. the active-run message includes a run id); body-parser messages are exposed; the agent's `failed` turn text is forwarded to the user as `chat.answer` after only placeholder rehydration; `UNKNOWN_TYPE` echoes the client's type string. `/health/ready` is unauthenticated and reports firewall worker/component state.

**Correctness and cleanup**

18. **Chat deletion does not remove Autopay results/audit** (append-only by trigger) and keeps `tool_aborts`; it does remove vault mappings and reference origins (chat-history.repository.ts:57-100). `DeletedCounts.transactions.results` is always 0.
19. **Two "run ids".** `chat.accepted.turnId` is the `RunRegistry` id used by `/chat/runs/:runId`; `chat.answer.runId` is `agent_runs.id`. Passing the latter to `/chat/runs/:runId` returns 404.
20. **Dead/unused exports.** `Auth.issueAgentToken`, `Auth.withAuth`, `toResolutionContext`, `hashPassword` are not used by the server (`/auth/me` still accepts agent tokens, none are issued). `createExecutionRequestHandler` is given no `allowedOrigins`, so its own CORS headers are never set; its header comment still lists a removed `approve` route.
21. **Stale comments.** [cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts) still describes the "future chat.send handler"; migration numbers in `chat-sessions.ts`/delete-history comments (15) differ from the test (22); repository comments call `userId` a wallet address although ids are UUIDs.
22. **Single-host assumptions.** Run registry, upload store, subscriptions, seed reviews and chat trace listeners are process-local; running two backend processes against one SQLite file is not supported.
23. **Cancel semantics.** `chat.cancel` with a `turnId` of a run that is not in this chat returns `cancelled:'nothing'`; with no `turnId` and an active turn it also returns `'nothing'` (use the turn id). The Stop result `shutting_down` is not surfaced.
24. **Execution handler is a separate error envelope** (`{ok:false, code, retryable, requestId}`, lowercase codes) from Express (`{code, message, requestId}`), and is mounted before the JSON parser (it logs through its own logger: ids, routes, statuses and codes only).
25. **Unclear from code:** how `ws` reports a frame over `maxPayload` (close code) is not set in this module.

## 11. Config knobs summary

See §5.3 for the table; none of the HTTP-edge limits listed under "Hard-coded" are environment-configurable. Only `HTTP_*`, `AUTH_SESSION_TTL_MS`, `AUTH_MAX_FAILED_LOGINS`, `AUTH_LOCKOUT_MINUTES`, `CHAT_*`, `FIREWALL_MAX_MESSAGE_BYTES`, `EXECUTION_TICKET_TTL_MS` and `AUTOPAY_*` are.
