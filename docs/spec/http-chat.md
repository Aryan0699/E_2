# HTTP/WebSocket server, chat service and authentication

## 1. Purpose & scope

This module is the `core` daemon's network edge. [`server.ts`](../../core/src/http/server.ts) is the process entry point: it loads config, opens the app DB, builds the firewall container, `Auth`, the agent runtime, the chat service and the execution runtime, then serves an Express REST API and a WebSocket endpoint (`/ws`) on one HTTP port. It also owns graceful shutdown. Authentication has two steps: username + password (scrypt, with lockout), then a SIWE wallet signature. Sessions are opaque bearer tokens held in memory. Chat runs over the WebSocket. Each `chat.send` goes through ownership and limit checks, takes a per-chat lock (`RunRegistry`), passes the input firewall, runs one agent turn through the `ChatAgentRuntime` port, and returns a reply whose placeholders are rehydrated for the owner only. The module also provides the *reference gate* the agent runtime uses on every tool call. The gate swaps placeholders for real values going into a tool and masks real values coming out. REST also covers phonebook, policy, uploads, run cancel/status, chat-history deletion and transaction history. Live execution-ticket updates go over the WebSocket (`ticket.*`).

| File | Lines | Role |
|---|---:|---|
| [auth.ts](../../core/src/auth.ts) | 370 | `Auth`: sign-up, password login with lockout, SIWE sign-in, session/agent tokens, guard, revoke; scrypt hashing; in-memory `UserStore` |
| [http/server.ts](../../core/src/http/server.ts) | 231 | Process bootstrap, wiring, listen, background firewall start, shutdown order |
| [http/app.ts](../../core/src/http/app.ts) | 118 | Express app: middleware stack, route mounting, `/execution` handler |
| [http/errors.ts](../../core/src/http/errors.ts) | 80 | `HttpError`, `toErrorResponse` (single error→status/code mapping for REST and WS) |
| [http/express.d.ts](../../core/src/http/express.d.ts) | 15 | Adds `req.id` and `req.auth` to Express `Request` |
| [http/controllers/auth.controller.ts](../../core/src/http/controllers/auth.controller.ts) | 94 | `/auth/*` handlers and body schemas |
| [http/controllers/cancel_prompt.controller.ts](../../core/src/http/controllers/cancel_prompt.controller.ts) | 87 | `/chat/runs/*` handlers |
| [http/controllers/delete_chat_history.controller.ts](../../core/src/http/controllers/delete_chat_history.controller.ts) | 60 | `DELETE /chat/sessions/:sessionId` |
| [http/controllers/health.controller.ts](../../core/src/http/controllers/health.controller.ts) | 41 | `/health/live`, `/health/ready` |
| [http/controllers/phonebook.controller.ts](../../core/src/http/controllers/phonebook.controller.ts) | 74 | `/phonebook/*` handlers and schemas |
| [http/controllers/policy.controller.ts](../../core/src/http/controllers/policy.controller.ts) | 24 | `/policy/*` handlers |
| [http/controllers/transaction_history.controller.ts](../../core/src/http/controllers/transaction_history.controller.ts) | 49 | `GET /chat/transactions` |
| [http/controllers/upload.controller.ts](../../core/src/http/controllers/upload.controller.ts) | 51 | `POST /chat/uploads`, magic-byte sniffing |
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
| [http/routes/policy.routes.ts](../../core/src/http/routes/policy.routes.ts) | 19 | `/policy` router |
| [http/routes/transaction_history.routes.ts](../../core/src/http/routes/transaction_history.routes.ts) | 33 | `/chat/transactions` router |
| [http/routes/upload.routes.ts](../../core/src/http/routes/upload.routes.ts) | 23 | `/chat/uploads` router, raw body limit |
| [http/services/cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts) | 194 | `RunRegistry`: in-memory live runs, AbortControllers, per-chat lock |
| [http/services/phonebook.service.ts](../../core/src/http/services/phonebook.service.ts) | 54 | Phonebook DB calls → HTTP errors |
| [http/services/policy.service.ts](../../core/src/http/services/policy.service.ts) | 121 | Per-wallet and across-wallet policy read/update with validation |
| [http/services/upload-store.ts](../../core/src/http/services/upload-store.ts) | 89 | In-memory TTL store for uploaded files |
| [http/ws/connection.ts](../../core/src/http/ws/connection.ts) | 109 | Per-socket state: session, expiry timer, rate limit, backpressure, subscriptions |
| [http/ws/dispatcher.ts](../../core/src/http/ws/dispatcher.ts) | 138 | WS message pipeline: rate → JSON → envelope → auth → handler → re-auth → validate |
| [http/ws/protocol.ts](../../core/src/http/ws/protocol.ts) | 89 | `WS_PATH`, close codes, envelope schemas, `ServerMessage` union |
| [http/ws/session-sockets.ts](../../core/src/http/ws/session-sockets.ts) | 32 | auth-session → open sockets index (for logout) |
| [http/ws/ws-server.ts](../../core/src/http/ws/ws-server.ts) | 117 | Upgrade handling, Origin check, auth timeout, heartbeat, close |
| [http/ws/handlers/chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts) | 75 | `chat.create/list/send/history/cancel` |
| [http/ws/handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts) | 87 | `ticket.subscribe/unsubscribe`; `hostContextOf` |
| [chat/agent-runtime.ts](../../core/src/chat/agent-runtime.ts) | 96 | Types-only port between core and an agent runtime |
| [chat/chat.service.ts](../../core/src/chat/chat.service.ts) | 237 | `ChatService`: one turn, cancel, list, history |
| [chat/chat-sessions.ts](../../core/src/chat/chat-sessions.ts) | 70 | Chat ownership in `agent_sessions`, list, startup recovery |
| [chat/reference-gate.ts](../../core/src/chat/reference-gate.ts) | 124 | `createReferenceGate`: placeholder→real value in tool args, value→placeholder in tool output |
| [chat/rehydrate.ts](../../core/src/chat/rehydrate.ts) | 42 | `createRehydrator`: placeholders→real values for the owner's socket |
| [chat/vault-resolver.ts](../../core/src/chat/vault-resolver.ts) | 73 | Resolve step (vault direct / ENS) writing `tool_resolutions`; `ensLookup` |
| [scripts/chat-client.ts](../../core/scripts/chat-client.ts) | 122 | Dev CLI: sign-up/login/SIWE, then interactive chat over `/ws` |
| [scripts/get-session-token.ts](../../core/scripts/get-session-token.ts) | 84 | Dev CLI: prints a fresh session token |

## 2. Architecture

```
                           ┌──────────────────────── node:http Server (HTTP_HOST:HTTP_PORT) ───────────────────────┐
 browser / CLI ── REST ──▶ │ Express app (app.ts)                                                                  │
                           │  requestId → requestLogger → nosniff → cors → [/execution → execution handler]       │
                           │  → express.json(32kb) → /health /auth /chat/uploads /phonebook /policy /chat/runs     │
                           │    /chat/sessions /chat/transactions → notFound → errorHandler(toErrorResponse)       │
                           │        │ authenticate(auth, actors) ──▶ Auth.authenticate(token)                       │
                           │                                                                                       │
 browser / CLI ── WS /ws ─▶│ ws-server.ts (upgrade: path + Origin check, auth timeout 5s, heartbeat 30s)           │
                           │   Connection (per socket) ──▶ Dispatcher.dispatch                                      │
                           │      rate/JSON/envelope → "auth" (Auth.authenticate, SessionSockets.add)               │
                           │      → handler lookup → Auth.authenticate(token, handler.allowed) → zod → handle()     │
                           │         ├─ chat.handlers ──▶ ChatService                                               │
                           │         └─ ticket.handlers ──▶ ExecutionService.getTicket / ExecutionEvents.subscribe  │
                           └───────────────────────────────────────────────────────────────────────────────────────┘

 ChatService.send ──▶ ChatSessionStore.assertOwner (chat-sessions.ts → app DB agent_sessions)
          │──▶ RunRegistry.start (per-chat lock, AbortController)  ◀── /chat/runs/:id/stop, chat.cancel, shutdown abortAll
          │──▶ firewall.run(...)  (core/src/firewall)  → verdict + sanitizedPrompt (placeholders)
          │──▶ ChatAgentRuntime.handle(sanitized, host, {signal, onEvent})  (agents/openai-sdk, loaded dynamically)
          │         └─ tool calls ─▶ ReferenceGate.resolveArgs / maskOutput (reference-gate.ts)
          │                              ├─ Resolver.call (vault-resolver.ts) → vault.findMappingsByName / recordResolutions / ENS
          │                              └─ vault.findResolutions / listMappings / listResolutions
          └──▶ createRehydrator(vault, scope)(turn.text) → emit chat.answer|question → Connection.send
```

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Used by |
|---|---|---|
| `UserRecord`, `UserStore` (types) | auth.ts | [core/src/users/database.ts](../../core/src/users/database.ts) (`DbUserStore`) |
| `ChatAgentRuntime`, `CreateChatAgentRuntime`, `ChatHost`, `ChatTurn`, `ChatEvent`, … | chat/agent-runtime.ts | [agents/openai-sdk/src/chat-runtime.ts](../../agents/openai-sdk/src/chat-runtime.ts) (implements `createChatAgentRuntime`) |
| `ReferenceGate`, `ChatScope` | chat/agent-runtime.ts | [agents/openai-sdk/src/index.ts](../../agents/openai-sdk/src/index.ts), [agents/openai-sdk/src/adapters/resolving-mcp-server.ts](../../agents/openai-sdk/src/adapters/resolving-mcp-server.ts), [core/src/mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts), [core/src/mcp/mcp_tools/reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) |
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
| `createExecutionRuntime`, `createConfiguredExecutionVerifier`, `createExecutionRequestHandler`, `ExecutionService`, `ExecutionEvents`, `TicketUpdate` | core/src/execution | tickets service, events, watcher, `/execution` handler |
| `STATUS_BY_CODE` | core/src/execution/http/execution-http.ts | ticket error → status in WS |
| `isTerminal` | core/src/domain/execution-ticket.ts | end of ticket subscription |
| `HostContext` (type) | core/src/orchestrator | identity shape for the execution service |
| `executionTicketStore`, `userPolicyStore`, `acrossWalletPolicyStore`, `chatHistoryRepository`, `transactionHistoryRepository` | core/src/repositories | DB access |
| `MappingFilter/Row`, `ResolutionFilter/Row/Scope`, `VaultRepository`, `Category`, `Source` | core/src/repositories/vault | vault reads/writes |
| `PLACEHOLDER_PREFIX`, `Category`, `ResolveResponse` | core/src/tools/resolve_tool/src/types.ts | placeholder prefixes; resolver response shape |
| `PolicyUpdateSchema`, `AcrossWalletLimitsUpdateSchema`, `PolicyConfigError`, `parseUserConfigurables`, `parseAcrossWalletLimits` | core/src/policy/config-loader.ts | policy schemas/parsing |
| `validatePolicyLimits`, `validateAcrossWalletLimits` | core/src/policy/policy_validator.ts | cross-field policy checks |
| `addContact`, `getContact`, …, `PhonebookContact`, `BlockedContactEntry` | core/src/phonebook/database.ts | phonebook persistence |
| `DbUserStore` | core/src/users/database.ts | accounts in app DB |
| `Address`, `ResolutionContext` (types) | core/src/reference-resolver.ts | session address type; `toResolutionContext` |
| `viem`, `viem/siwe`, `viem/ens`, `viem/chains` | npm | SIWE parse/verify, nonce, ENS |
| `express`, `cors`, `ws`, `zod` | npm | server, WS, validation |

## 4. Per-file reference

### 4.1 [auth.ts](../../core/src/auth.ts)

Accounts, login and sessions. Login order: `signUp` → `logIn` (password, returns `loginToken`) → `createNonce` + `signIn` (SIWE). Nonces, login tokens, session tokens and failure counters are kept **in memory** (lost on restart). Accounts are kept in a `UserStore`.

**Types/constants**

| Name | Definition |
|---|---|
| `AuthErrorCode` | `'NONCE_INVALID' \| 'MESSAGE_INVALID' \| 'CHAIN_NOT_ALLOWED' \| 'SIGNATURE_INVALID' \| 'TOKEN_INVALID' \| 'TOKEN_EXPIRED' \| 'ACTOR_NOT_ALLOWED' \| 'USERNAME_TAKEN' \| 'CREDENTIALS_INVALID' \| 'ACCOUNT_LOCKED' \| 'WALLET_TAKEN'` |
| `class AuthError extends Error` | `constructor(readonly code: AuthErrorCode)`; `message = code`, `name = 'AuthError'` |
| `Actor` | `'user' \| 'agent'` (agent = LLM; cannot approve/execute) |
| `AccountType` | `ResolutionContext['account']['type']` (wire values `'eoa' \| 'simple' \| 'kernel'` per `WalletLoginBody`) |
| `Session` | `{ sessionId, userId (random UUID from sign-up), address (lowercase), accountType, chainId, actor, expiresAt (ms) }`, all readonly |
| `UserRecord` | `{ userId, username, passwordHash }` |
| `UserStore` | `create(user): boolean` (false if username taken); `findByUsername`; `findById`; `listWallets(userId): Address[]` (lowercase, oldest first); `linkWallet(userId, address): boolean` (false if owned by another user) |
| `LoginResult` | `{ userId, username, loginToken, expiresAt, wallets: Address[] }` |
| `AuthOptions` | `domain`, `chainIds`, `client: PublicClient`, optional `users` (default `InMemoryUserStore`), `sessionTtlMs` (15 min), `agentTtlMs` (10 min), `nonceTtlMs` (5 min), `loginTtlMs` (5 min), `maxFailedLogins` (3), `lockoutMs` (15 min), `now` (`Date.now`) |
| `SWEEP_INTERVAL_MS` | 60 000. The lazy sweep runs at most once per interval |
| `EXPIRED_TOKEN_GRACE_MS` | 1 h. Expired session tokens are kept this long so callers get `TOKEN_EXPIRED` rather than `TOKEN_INVALID` |
| `KEY_LEN` | 64 (scrypt output bytes) |
| `DUMMY_HASH` | Random `scrypt$…$…` value, verified when the username does not exist (timing equalisation) |

**class `Auth`**. Private state: `#nonces: Map<nonce, expiresAt>`, `#logins: Map<loginToken, {userId, expiresAt}>`, `#tokens: Map<token, Session>`, `#failures: Map<username, {count, lockedUntil}>`, `#opts`, `#nextSweepAt`.

| Method | Signature | Behaviour / side effects | Errors |
|---|---|---|---|
| constructor | `(options: AuthOptions)` | Merges defaults | — |
| `signUp` | `(username, password) → Promise<{userId, username}>` | Normalises the username (trim + lowercase). Hashes with scrypt. `users.create` with a `randomUUID()` userId | `USERNAME_TAKEN` (existing name, or `create` returned false in a race) |
| `logIn` | `(username, password) → Promise<LoginResult>` | Sweeps. If `#failures[name].lockedUntil > now` → locked. Always runs `verifyPassword` (against `DUMMY_HASH` if the user is unknown). On failure: increments count. At `>= maxFailedLogins` stores `{count:0, lockedUntil: now+lockoutMs}`. Counted per username whether or not the account exists. On success: clears failures, issues a 32-byte base64url `loginToken` (TTL `loginTtlMs`), returns linked wallets | `ACCOUNT_LOCKED` (also on the failure that reaches the limit), `CREDENTIALS_INVALID` |
| `createNonce` | `() → string` | Sweeps. `generateSiweNonce()`, stored with TTL `nonceTtlMs` | — |
| `signIn` | `(loginToken, message, signature: 0x…, accountType) → Promise<string>` | Consumes the login token first, so it is single-use even on failure. `parseSiweMessage`. Consumes the nonce *before* verifying. Checks chainId ∈ `chainIds`. `verifySiweMessage(client, {message, signature, domain, nonce, time: now})` (EOA offline; smart accounts via RPC; any throw → false). Lowercases the address. `users.findById`, `users.linkWallet`. Issues a `user` session (TTL `sessionTtlMs`) | `TOKEN_INVALID` (unknown login token or user vanished), `TOKEN_EXPIRED`, `MESSAGE_INVALID` (no address/nonce/chainId), `NONCE_INVALID` (unknown/expired), `CHAIN_NOT_ALLOWED`, `SIGNATURE_INVALID` (bad signature, wrong domain, expiry), `WALLET_TAKEN` |
| `issueAgentToken` | `(userToken) → string` | Authenticates as `['user']`. Issues a token with the same session fields, `actor:'agent'`, `expiresAt = min(user.expiresAt, now+agentTtlMs)` | from `authenticate` |
| `authenticate` | `(token, allowed: readonly Actor[]) → Session` | Sweeps. Looks up the token. Expired → deletes it and throws. Checks the actor | `TOKEN_INVALID`, `TOKEN_EXPIRED`, `ACTOR_NOT_ALLOWED` |
| `withAuth` | `<A,R>(allowed, step: (session, ...A) => R) → (token, ...A) => R` | Wraps a function behind `authenticate` | from `authenticate` |
| `revoke` | `(userToken) → void` | Authenticates `['user']`, then deletes every token (user and agent) with the same `sessionId` | from `authenticate` (agent token → `ACTOR_NOT_ALLOWED`) |
| `#sweep` | `() → void` | No-op if `now < #nextSweepAt`. Drops expired nonces, login tokens, expired locks (`lockedUntil>0 && <now`), and session tokens past `expiresAt + 1h` | — |
| `#issue` | `(session) → string` | New random token → `#tokens` | — |

**Functions**

- `toResolutionContext(session, source: Source): ResolutionContext` → `{ userId, sessionId, chainId, source, account: { type: accountType, address } }`.
- `normalizeUsername(u)` (internal): `trim().toLowerCase()`.
- `hashPassword(password): Promise<string>` (exported): 16-byte salt, scrypt 64 bytes → `"scrypt$<salt b64>$<hash b64>"`.
- `verifyPassword(password, stored): Promise<boolean>` (internal): returns false if the scheme is not `scrypt` or parts are missing; otherwise scrypt + `timingSafeEqual`.
- `token()` (internal): `randomBytes(32).toString('base64url')`.

**class `InMemoryUserStore implements UserStore`**: `#byId: Map`, `#walletOwner: Map<Address, userId>` (insertion order). `create` returns false on a duplicate username. `findByUsername` is a linear scan. `linkWallet` returns `owner === userId` if the wallet is already owned, otherwise links it and returns true.

### 4.2 [http/server.ts](../../core/src/http/server.ts)

Entry point (runs `main()` at import time). Constant `SHUTDOWN_TIMEOUT_MS = 15 000`.

- `requireServerConfig(config) → { siweDomain, chainIds, rpcUrl }`: throws `ConfigError` listing each missing `HTTP_ALLOWED_ORIGINS`, `AUTH_SIWE_DOMAIN`, `AUTH_CHAIN_IDS`, `AUTH_RPC_URL`.
- `loadChatRuntime(modulePath, logger, references) → Promise<ChatAgentRuntime>`: `import(pathToFileURL(modulePath))`. Throws `Error` if `createChatAgentRuntime` is not a function. Calls it with `{ logger: logger.child({module:'agent'}), references }`.
- `loginLimits() → { maxFailedLogins, lockoutMs }`: reads `AUTH_MAX_FAILED_LOGINS` (default 3) and `AUTH_LOCKOUT_MINUTES` (default 15) **directly from `process.env`**. Throws `ConfigError` if a value is not a positive integer.
- `main()` order:
  1. `loadConfig` → `setConfig`. `createLogger` → `setLogger`. `requireServerConfig`.
  2. `initDatabase()`. `recoverInterruptedRuns()` (logs a warning if > 0).
  3. `createFirewallContainer(config, logger)`. `new Auth({domain, chainIds, client: createPublicClient(http(rpcUrl)), sessionTtlMs: config.auth.sessionTtlMs, users: new DbUserStore(), ...loginLimits()})`.
  4. `new SessionSockets()`, `new UploadStore()`, `createPolicyService(userPolicyStore, acrossWalletPolicyStore)`, `new RunRegistry()`.
  5. `createVaultResolver(container.vault, ensLookup(config.execution.rpcUrls[1]))` → `createReferenceGate({vault, resolver})`.
  6. `await loadChatRuntime(config.chat.agentModule, …)`. This starts the agent and its MCP child before listening.
  7. `new ChatService({ runtime, firewall: container.firewall, firewallReady: () => firewallReady, runs, vault, sessions: {create: createChatSession, assertOwner: assertChatOwner, list: listChatSessions}, logger, limits: config.chat })`.
  8. `getDb()`, then `createExecutionRuntime({ store: executionTicketStore, verifier: createConfiguredExecutionVerifier(config.execution) })`.
  9. `createApp({...})`, `createServer(app)`, `attachWebSocket(server, { …, maxPayload: config.firewall.maxMessageBytes, handlers: [...chatHandlers(chat, config.chat), ...createTicketHandlers({service, events})] })`.
  10. `server.listen(port, host)`. On a listen error: `ws.close()`, `runtime.close()`, `container.close()`, `closeDatabase()`, rethrow.
  11. `execution.watcher.start()`. Then `container.firewall.start()` runs in the background and sets `firewallReady = true` on success. Failure is only logged.
  12. SIGINT/SIGTERM → `shutdown`.
- `shutdown(signal)`: a second signal → `process.exit(1)`. An unref'd 15 s timer forces `exit(1)`. Order: `runs.abortAll('server shutting down')` → `ws.close()` → `server.close()` + `closeIdleConnections()` → `runtime.close()` → `execution.watcher.stop()` → `container.close()` → `closeDatabase()` → `exit(0)`. Any throw → `exit(1)`.
- Top level: `main().catch` prints `ConfigError.message` (or the error) to stderr and exits 1.

### 4.3 [http/app.ts](../../core/src/http/app.ts)

`AppDeps`: `auth`, `firewall`, `sockets`, `uploads`, `policy?` (no `/policy` routes if absent), `runs`, `logger`, `allowedOrigins`, `trustProxy`, `siweDomain`, `chainIds`, `execution?: { service: Pick<ExecutionService,'getTicket'|'approve'|'submitStep'|'reject'> }`. `BEARER = /^Bearer ([A-Za-z0-9_-]+)$/`.

`createApp(deps): Express`, middleware in order:
1. `x-powered-by` disabled. `trust proxy` = 1 if `trustProxy`, otherwise false.
2. `requestId()`, `requestLogger(logger.child({module:'http'}))`, header `X-Content-Type-Options: nosniff`.
3. `cors({ origin: allowedOrigins, methods: GET/POST/PUT/DELETE, allowedHeaders: Authorization, Content-Type, X-Request-Id, exposedHeaders: X-Request-Id, Retry-After, maxAge: 600 })`.
4. If `execution`: `/execution` → `createExecutionRequestHandler({ service, authenticate, logger })`, mounted **before** the JSON parser. `authenticate(req)` parses the Bearer token and returns `hostContextOf(auth.authenticate(token, ['user']))`, or `undefined` on any error (handler answers 401). See the execution module doc for its routes.
5. `express.json({ limit: '32kb' })`.
6. Routers: `/health`, `/auth`, `/chat/uploads`, `/phonebook` (with `new PhonebookService()` created inline), `/policy` (optional), `/chat/runs`, `/chat/sessions` (with `chatHistoryRepository`), `/chat/transactions` (with `transactionHistoryRepository`).
7. `notFound()`, `errorHandler(logger.child({module:'http'}))`.

### 4.4 [http/errors.ts](../../core/src/http/errors.ts)

- `class HttpError extends Error { constructor(readonly status: number, readonly code: string, message?: string) }`. `message` defaults to `code`.
- `interface ErrorResponse { status; code; message; issues?: {path, message}[] }`.
- `AUTH_STATUS`: MESSAGE_INVALID 400. NONCE_INVALID, SIGNATURE_INVALID, TOKEN_INVALID, TOKEN_EXPIRED, CREDENTIALS_INVALID 401. CHAIN_NOT_ALLOWED, ACTOR_NOT_ALLOWED 403. USERNAME_TAKEN, WALLET_TAKEN 409. ACCOUNT_LOCKED 429.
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
- `deleteHistory`: if `runs.listActive(userId)` has a run for this sessionId → 409. Otherwise `history.deleteSession({sessionId, userId, includeTransactions})`. `not_found` → 404. Success → 200 `{ sessionId, includeTransactions, deleted }`.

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
- Routes: user-only. PUT bodies are validated with `PolicyUpdateSchema` / `AcrossWalletLimitsUpdateSchema` (see §5.1).

**transaction_history** ([controller](../../core/src/http/controllers/transaction_history.controller.ts), [routes](../../core/src/http/routes/transaction_history.routes.ts))
- `TRANSACTION_HISTORY_DEFAULT_LIMIT = 50`, `TRANSACTION_HISTORY_MAX_LIMIT = 200`. `Digits = /^\d{1,16}$/ → Number`.
- `ListQuery = object({ sessionId?: /^[A-Za-z0-9_-]{1,128}$/, timestamp?: Digits, limit?: Digits.pipe(int 1..200) }).strict()`. Unknown keys such as `userId` → 400.
- `listTransactions` → `transactions.listForUser({userId, sessionId, timestamp, limit ?? 50})` → `{ transactions: TransactionRecord[] }`.

**upload** ([controller](../../core/src/http/controllers/upload.controller.ts), [routes](../../core/src/http/routes/upload.routes.ts))
- `MAX_UPLOAD_BYTES = 10 MiB`. The route runs `authenticate(['user'])`, then `express.raw({ type: () => true, limit: 10 MiB })` (413 when over the limit), then `upload`.
- `sniffFileType(data): UploadMimeType | null` checks magic bytes: PNG 8-byte signature, JPEG `FF D8 FF`, WebP `RIFF....WEBP`, GIF `GIF87a/GIF89a`, PDF `%PDF-`.
- `upload`: body is not a Buffer or is empty → 400 `EMPTY_UPLOAD`. Unknown type → 415 `UNSUPPORTED_MEDIA_TYPE`. Otherwise `uploads.put(userId, mime, body)` → 201 `{ uploadId, mimeType, size, expiresAt }`.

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
- `UploadMimeType = 'image/png'|'image/jpeg'|'image/webp'|'image/gif'|'application/pdf'`.
- `StoredUpload { uploadId, userId, mimeType, data: Buffer, expiresAt }`.
- `UploadStoreOptions { ttlMs? = 15 min, maxPerUser? = 10, maxTotalBytes? = 200 MiB, now? }`.
- `class UploadStore`:
  - `put(userId, mime, data)`: sweeps. User already holds `maxPerUser` → 429 `TOO_MANY_UPLOADS`. Total bytes would exceed the cap → 503 `UPLOAD_CAPACITY`. Stores the file under a `randomUUID()`.
  - `take(uploadId, userId)`: one-shot removal. Unknown, another user's, or expired → 404 `UPLOAD_NOT_FOUND`.
  - Private `#sweep` and `#delete` maintain `#totalBytes`.

### 4.9 WebSocket

**[protocol.ts](../../core/src/http/ws/protocol.ts)**
- `WS_PATH = '/ws'`.
- `CLOSE = { GOING_AWAY: 1001, POLICY_VIOLATION: 1008, UNAUTHORIZED: 4401, SESSION_ENDED: 4410 }`.
- `ClientEnvelope = strictObject({ id: string 1..64, type: string 1..64, payload?: unknown })`.
- `AuthPayload = strictObject({ token: string 1..256 })`.
- `ServerMessage` = `auth.ok` | `ticket.update` | `ticket.unsubscribed` | `error` | `ChatServerMessage`. `ChatServerMessage` = `ChatOutbound & {replyTo}` | `chat.created` | `chat.list.result` | `chat.history.result` | `chat.cancelled`. Fields are listed in §5.2.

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
  - `#authenticateConnection`: if the connection already has a session → `error ALREADY_AUTHENTICATED` (non-fatal). Otherwise `AuthPayload.parse`, `auth.authenticate(token, ['user'])`, `conn.setSession`, `sockets.add(sessionId, ws)`, and send `auth.ok {replyTo, expiresAt, address, chainId}`.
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

**[handlers/chat.handlers.ts](../../core/src/http/ws/handlers/chat.handlers.ts)**: `chatHandlers(chat, {maxTextChars}) → MessageHandler[]`. All handlers allow `['user']`. `ChatId = z.uuid()`. Schemas and replies are in §5.2. `chat.send` forwards each `ChatOutbound` with `replyTo` added, and passes `session.address` as `walletAddress`.

**[handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts)**
- `MAX_TICKET_SUBSCRIPTIONS = 10`. `TicketPayload = strictObject({ ticketId: /^[A-Za-z0-9._:-]{1,128}$/ })`.
- `TicketHandlerDeps { service: Pick<ExecutionService,'getTicket'>, events: ExecutionEvents }`.
- `hostContextOf(session): HostContext` → `{ userId, walletId: session.address, sessionId: session.sessionId, source: 'USER' }`. Also used by app.ts for `/execution`.
- `key(id) = 'ticket:'+id`.
- `createTicketHandlers(deps)` returns:
  - `ticket.subscribe`: `service.getTicket(id, hostContextOf(session))`. Not ok → `HttpError(STATUS_BY_CODE[code] ?? 400, code.toUpperCase())`, e.g. `TICKET_NOT_FOUND`. Already subscribed → sends a `ticket.update` with `replyTo` and the current state, without adding a second listener. At 10 subscriptions → 429 `TOO_MANY_SUBSCRIPTIONS`. Otherwise registers the subscription, `events.subscribe(ticketId, send)`, and sends the snapshot with `replyTo`. Each pushed update whose `ticket.status` is terminal (`isTerminal`) removes the subscription.
  - `ticket.unsubscribe`: `removeSubscription`, then always replies `ticket.unsubscribed`.

### 4.10 Chat

**[agent-runtime.ts](../../core/src/chat/agent-runtime.ts)**: types only. This is the port contract.

| Type | Fields / members |
|---|---|
| `PassedVerdict` | `'ALLOW' \| 'SUSPICIOUS'` |
| `ChatHost` | `userId`, `chatSessionId`, `turnId` (= RunRegistry id = firewall promptId), `firewall: {verdict: PassedVerdict, traceId}`, `walletAddress?` |
| `ChatEvent` | `{type:'planning'}` \| `{type:'planned', steps}` \| `{type:'step', index, total, state:'started'\|'succeeded'\|'failed'}` \| `{type:'answering'}` \| `{type:'resumed'}` \| `{type:'previous_question_expired'}` |
| `ChatTurnOptions` | `signal: AbortSignal`, `onEvent(event)` (sync, this turn only) |
| `ChatTurnStatus` | `'completed' \| 'failed' \| 'waiting' \| 'cancelled'` |
| `ChatTurn` | `status`, `runId: string\|null` (agent_runs.id; may span turns), `text` (sanitized, may contain placeholders) |
| `ChatHistoryMessage` | `role: 'user'\|'assistant'`, `content` (sanitized), `createdAt` |
| `ChatScope` | `userId`, `chatSessionId` |
| `ReferenceGate` | `resolveArgs(args \| null, scope) → Promise<{ok:true, args} \| {ok:false, code, message}>`; `maskOutput(text, scope) → Promise<string>` |
| `ChatAgentRuntime` | `handle(text, host, options) → Promise<ChatTurn>` (resolves on failure/abort, rejects only on bugs); `cancelWaiting(scope) → Promise<ChatTurn\|null>`; `history(chatSessionId, limit) → ChatHistoryMessage[]` (oldest first); `close()` |
| `ChatAgentRuntimeDeps` | `logger`, `references?: ReferenceGate` |
| `CreateChatAgentRuntime` | `(deps) → Promise<ChatAgentRuntime>`. The module named by `CHAT_AGENT_MODULE` must export it as `createChatAgentRuntime` |

**[chat.service.ts](../../core/src/chat/chat.service.ts)**
- `ChatOutbound`:
  - `chat.accepted {turnId}`
  - `chat.status {turnId, event: ChatEvent | {type:'firewall'}}`
  - `chat.warning {turnId, code:'INPUT_SUSPICIOUS', message}`
  - `chat.blocked {turnId, reasonCode, message}`
  - `chat.answer {turnId, runId, status:'completed'|'failed'|'cancelled', text}`
  - `chat.question {turnId, runId, text}`
  - `chat.error {turnId, code, message}`
- `ChatLimits { maxTextChars, runTimeoutMs, maxRunsPerUser, maxPendingFirewall }`.
- `ChatSessionStore { create(userId): string; assertOwner(chatSessionId, userId): void; list(userId, limit): ChatSummaryRow[] }`.
- `ChatSummary { chatSessionId, title|null, messageCount, createdAt, updatedAt }`. `TITLE_CHARS = 60`.
- `ChatServiceDeps { runtime, firewall: {run}, firewallReady: () => boolean, runs, vault: PlaceholderSource, sessions, logger, limits }`.
- Messages: `SUSPICIOUS_MESSAGE` and `BLOCKED_MESSAGE` are fixed user-facing strings.
- `class ChatService`. State: `#pendingFirewall` counter.
  - `createChat(userId)` → `sessions.create`. Logs.
  - `send(userId, chatSessionId, text, emit, walletAddress?)`: see §6.1. Throws **only before** `chat.accepted`: `CHAT_NOT_FOUND` 404, `CHAT_TEXT_TOO_LONG` 413, `CHAT_TOO_MANY_RUNS` 429, `FIREWALL_UNAVAILABLE` 503, `CHAT_OVERLOADED` 503, `RunAlreadyActiveError` (→ `CHAT_BUSY` 409), or the shutdown `Error` from `runs.start` (→ 500). After acceptance it emits exactly one terminal message and always calls `runs.finish(turnId, final)`.
  - `cancel(userId, chatSessionId)`: `assertOwner`. If the chat has an active run → `runs.stop(runId, userId, 'cancelled by user')` and returns `{cancelled:'turn'}`. The `StopResult` is ignored. Otherwise it takes the per-chat lock (`runs.start` with a fresh id), calls `runtime.cancelWaiting(scope)`, and returns `{cancelled:'nothing'}` or `{cancelled:'question', text: rehydrated}`. The lock is released in `finally`.
  - `list(userId, limit)`: maps rows. Title = rehydrated `firstMessage` with whitespace collapsed, truncated to 59 chars + `…` when longer than 60. Null when there is no first message.
  - `history(userId, chatSessionId, limit)`: `assertOwner`, then `runtime.history` with each message rehydrated.
  - `#emitAborted(emit, turnId, runId, timedOut)`: on timeout emits `chat.error CHAT_TIMEOUT` and returns `'failed'`. Otherwise emits `chat.answer {status:'cancelled', text:'Stopped.'}` and returns `'cancelled'`.

**[chat-sessions.ts](../../core/src/chat/chat-sessions.ts)**: app DB SQL.
- `createChatSession(userId, now=Date.now()) → id`: `INSERT INTO agent_sessions (id, user_id, created_at, updated_at)` with a `randomUUID()` id.
- `assertChatOwner(chatSessionId, userId)`: `SELECT user_id …`. A missing row or a mismatch (including NULL owner) → `HttpError(404,'CHAT_NOT_FOUND')`.
- `ChatSummaryRow { id, firstMessage|null, messageCount, createdAt, updatedAt }`.
- `listChatSessions(userId, limit)`: subqueries for the first `user` message and the count over `agent_messages`. Ordered by `updated_at DESC, created_at DESC`, with LIMIT.
- `recoverInterruptedRuns(now) → number`: in one transaction, sets pending `agent_steps` of running runs to `skipped`, and sets `agent_runs` with status `running` to `failed`, `error='interrupted'`, `finished_at=now`. Returns the number of runs changed. `waiting` runs are untouched.

**[reference-gate.ts](../../core/src/chat/reference-gate.ts)**
- `ReferenceVault { findResolutions(scope, names); listMappings(filter); listResolutions(filter) }`. `Resolver { call({placeholder, tag}, {userId, sessionId, source:'USER'}) → Promise<ResolveResponse> }`.
- Constants:
  - `TOKEN = /<([A-Za-z_]+?)([1-9]\d{0,8})>/g`.
  - `CATEGORY_BY_PREFIX` = inverse of `PLACEHOLDER_PREFIX`: `Placeholder_Eth_name`, `Placeholder_Contact_name`, `Placeholder_Phone_number`, `Placeholder_Email_id`, `Placeholder_Public_address`, `Placeholder_Transaction_hash`, `Placeholder_Number`.
  - `MIN_MASK_LENGTH = 6`, `MAX_ROWS = 10 000`.
- Internal helpers: `collectStrings` (deep walk), `replaceStrings` (deep map of strings), `escapeRegExp`, `fail(code, message)`.
- `createReferenceGate({vault, resolver}): ReferenceGate`:
  - `resolveArgs(args, scope)`:
    1. Null args, or no tokens found in any string value → returned unchanged.
    2. For each unique token: `Resolved` prefix → kept as is. Unknown prefix → skipped, left in the text. Known prefix → `resolver.call`. A non-SUCCESS result or missing `resolvedPlaceholder` → `{ok:false, code:'REFERENCE_NOT_RESOLVED', message:"<tok> could not be resolved (<unresolvedReason|errorCode|UNRESOLVED>)."}`.
    3. `vault.findResolutions({userId, sessionId: chatSessionId, source:'USER'}, names)`. Any name missing → `REFERENCE_NOT_FOUND` ("… is not a known reference in this chat.").
    4. Deep-replaces tokens with `resolved_value`.
  - The resolver writes `tool_resolutions` rows. The gate itself only reads.
  - `maskOutput(text, scope)`: builds a value→placeholder map from `listMappings` (`placeholder_value` → `placeholder_name`) and `listResolutions` (`resolved_value` → `source_placeholder`). Only rows with `source==='USER'` and `tag!=='number'` are used, and keys are lowercased. Keeps values ≥ 6 chars, longest first, and builds one case-insensitive alternation regex. Returns the text unchanged if nothing qualifies.

**[rehydrate.ts](../../core/src/chat/rehydrate.ts)**
- `PlaceholderSource { listMappings; listResolutions }`. `RehydrateScope { userId, chatSessionId }`.
- `MAX_ROWS = 10 000`. `PLACEHOLDER = /<[A-Za-z_]+[1-9]\d*>/g`.
- `createRehydrator(vault, scope) → (text) => string`: reads the vault once. With `USER`-source rows, maps `placeholder_name→placeholder_value` and `resolved_placeholder→resolved_value`. Number tags are included, unlike in masking. Unknown placeholders are left as is. With no rows it returns an identity function.

**[vault-resolver.ts](../../core/src/chat/vault-resolver.ts)**
- `DIRECT = {number, phone_number, email_id, public_address, transaction_hash}`. `ADDRESS = /^0x[0-9a-fA-F]{40}$/`. `EnsLookup = (name) => Promise<string|null>`.
- `ensLookup(rpcUrl?, client?) → EnsLookup | null`: returns null if neither is given. Otherwise builds a mainnet client (`http(rpcUrl, {timeout:10s, retryCount:1})`) and calls `getEnsAddress({name: normalize(name.trim())})`. Any error → null.
- `response(partial)` (internal): a full `ResolveResponse` with defaults (`status:'ERROR'`, nulls, `warnings: []`).
- `createVaultResolver(vault: Pick<VaultRepository,'findMappingsByName'|'recordResolutions'>, ens) → Resolver`. `call` works as follows:
  - No mapping → `UNRESOLVED / PLACEHOLDER_NOT_FOUND`.
  - Tag mismatch → `ERROR / PLACEHOLDER_CATEGORY_MISMATCH`.
  - DIRECT tag → stored value, resolver `vault_direct`. `ethereum_name` with ENS available → lowercased address if it matches `ADDRESS`, resolver `ens`. Anything else (e.g. `contact_name`), or ENS unavailable → `UNRESOLVED / NO_TRUSTED_RESOLUTION`.
  - Success → `vault.recordResolutions(context, [{sourcePlaceholder, tag, resolvedValue, resolver}])` → `SUCCESS` with `resolvedPlaceholder` (e.g. `<Resolved1>`).
  - Any throw → `ERROR / RESOLVE_FAILED`.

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
| POST | `/chat/uploads` | user | raw bytes (any Content-Type), ≤10 MiB | 201 `{uploadId, mimeType, size, expiresAt}` | 400 EMPTY_UPLOAD, 413 entity.too.large, 415 UNSUPPORTED_MEDIA_TYPE, 429 TOO_MANY_UPLOADS, 503 UPLOAD_CAPACITY |
| GET | `/phonebook/` | user | — | 200 `{contacts: PhonebookContact[]}` (`{name, address, createdAt, updatedAt}`) | 401 |
| POST | `/phonebook/add` | user | `contactSchema`: `name` trim 1..64, `address` (viem `isAddress`, lowercased) | 201 `{contact}` | 400, 409 CONTACT_EXISTS |
| PUT | `/phonebook/update` | user | `contactSchema` | 200 `{contact}` | 400, 404 CONTACT_NOT_FOUND |
| DELETE | `/phonebook/delete` | user | `deleteContactSchema`: `name` | 204 | 400, 404 CONTACT_NOT_FOUND |
| GET | `/phonebook/blocked` | user | — | 200 `{blocked: BlockedContactEntry[]}` (`{userId, walletId, blockedAddress, name}`) | 401 |
| POST | `/phonebook/blocked` | user | `blockContactSchema`: `blockedAddress`, `name?` trim ≤64 | 201 `{blocked}` | 400 |
| DELETE | `/phonebook/blocked` | user | `unblockContactSchema`: `blockedAddress` | 204 | 400, 404 BLOCKED_CONTACT_NOT_FOUND |
| GET | `/policy/` | user | — | 200 `{policy: VisiblePolicy \| null}` for (userId, session wallet) | 401 |
| PUT | `/policy/` | user | `PolicyUpdateSchema` (strict, all optional): `supportedOperations[]` (min 1), `allowedChains[]` (min 1), `maximumTransactionAmounts[]`, `maximumPromptAmounts[]`, `maximumGasCosts[] {chainId, amount}`, `dailySpendingLimits[]`, `monthlySpendingLimits[]`. AssetLimit = `{chainId, asset:'native'\|0xaddr, amount: uint string}`. `autopay`/`version` rejected | 200 `{success:true, policy}` | 400 VALIDATION_FAILED; 422 `{success:false, reason, policyId}` (19 = missing initial fields or parse error; others from the validator) |
| GET | `/policy/across-wallets` | user | — | 200 `{limits: AcrossWalletLimits \| null}` | 401 |
| PUT | `/policy/across-wallets` | user | `AcrossWalletLimitsUpdateSchema` (strict, optional): `dailyTransLimitAcrossWallets[]`, `monthlyTransLimitAcrossWallets[]` (AssetLimit) | 200 `{success:true, limits}` | 400; 422 `{success:false, reason, policyId}` |
| GET | `/chat/runs/active` | user | — | 200 `{runs: RunView[]}` (no-store) | 401 |
| GET | `/chat/runs/:runId` | user | `runId` `/^[A-Za-z0-9_-]{1,64}$/` | 200 `RunView` (no-store) | 400, 404 RUN_NOT_FOUND |
| POST | `/chat/runs/:runId/stop` | user | `StopRunBody` strict: `reason?` trim 1..200. An empty body is allowed | 202 `{runId, status:'stopping'}` | 400, 404 RUN_NOT_FOUND, 409 RUN_ALREADY_FINISHED, 503 SERVER_SHUTTING_DOWN |
| DELETE | `/chat/sessions/:sessionId` | user | `sessionId` `/^[A-Za-z0-9_-]{1,128}$/`. Query `transactions?=true\|false` | 200 `{sessionId, includeTransactions, deleted:{messages, runs, steps, transactions: {tickets, ticketSteps, results, orchestratorRuns} \| null}}` | 400, 404 SESSION_NOT_FOUND, 409 SESSION_HAS_ACTIVE_RUN |
| GET | `/chat/transactions` | user | Query, strict: `sessionId?` (id regex), `timestamp?` (digits), `limit?` (1..200, default 50) | 200 `{transactions: TransactionRecord[]}`, newest first. Record: `{ticketId, sessionId, requestId, status, chainId, account{type,address}, intentHash, stepCount, executedSteps, reasonCode, createdAt, updatedAt, expiresAt, steps[{stepIndex, txHash, status, blockNumber, nonce, reasonCode, createdAt, updatedAt}]}` | 400, 401 |
| GET / POST | `/execution/tickets/:id`, `…/approve`, `…/reject`, `…/steps/:n` | user (Bearer → `hostContextOf`) | Owned by the execution module (`createExecutionRequestHandler`) | see the execution module doc | 401 `unauthenticated` (execution's own `{ok:false, code, retryable}` shape) |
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
| `chat.send` | user | `{ chatSessionId: uuid, text: string.trim() 1..CHAT_MAX_TEXT_CHARS }` | Before acceptance: `error`. After: `chat.accepted` → `chat.status{firewall}` → [`chat.warning`] → `chat.status{…agent events}`* → exactly one of `chat.answer` / `chat.question` / `chat.blocked` / `chat.error`. All carry `replyTo` = this message's id |
| `chat.history` | user | `{ chatSessionId: uuid, limit?: int 1..50 = 20 }` | `chat.history.result {replyTo, chatSessionId, messages: ChatHistoryMessage[]}` |
| `chat.cancel` | user | `{ chatSessionId: uuid }` | `chat.cancelled {replyTo, chatSessionId, cancelled:'turn'\|'question'\|'nothing', text?}`. For `turn`, the original `chat.send` later ends with its own `chat.answer{status:'cancelled'}` |
| `ticket.subscribe` | user | `{ ticketId: /^[A-Za-z0-9._:-]{1,128}$/ }` | `ticket.update {replyTo, ticketId, update}` at once, then pushed `ticket.update {ticketId, update}` until a terminal status. Errors: `TICKET_NOT_FOUND` (missing or not owned), `TICKET_EXPIRED`, …, `TOO_MANY_SUBSCRIPTIONS` |
| `ticket.unsubscribe` | user | `{ ticketId }` | `ticket.unsubscribed {replyTo, ticketId}` (sent even if there was no subscription) |

| Server type | Fields | When |
|---|---|---|
| `auth.ok` | `replyTo, expiresAt, address, chainId` | successful `auth` |
| `error` | `replyTo?` (absent for RATE_LIMITED / INVALID_MESSAGE), `code, message, issues?` | any dispatcher or handler failure, including chat errors before acceptance |
| `chat.created` | `replyTo, chatSessionId` | `chat.create` |
| `chat.list.result` | `replyTo, chats[{chatSessionId, title\|null, messageCount, createdAt, updatedAt}]` | `chat.list` |
| `chat.history.result` | `replyTo, chatSessionId, messages[{role, content (rehydrated), createdAt}]` | `chat.history` |
| `chat.cancelled` | `replyTo, chatSessionId, cancelled, text?` | `chat.cancel` |
| `chat.accepted` | `replyTo, turnId` | lock taken (turn id = RunRegistry run id usable with `/chat/runs/:runId`) |
| `chat.status` | `replyTo, turnId, event` where event ∈ `{type:'firewall'}` ∪ `ChatEvent` | before the firewall; each agent `onEvent` |
| `chat.warning` | `replyTo, turnId, code:'INPUT_SUSPICIOUS', message` | firewall verdict SUSPICIOUS |
| `chat.blocked` | `replyTo, turnId, reasonCode, message` | firewall BLOCK (or `blocked` / `sanitizedPrompt===null`) |
| `chat.answer` | `replyTo, turnId, runId\|null, status: completed\|failed\|cancelled, text` | agent finished, or stopped (`text:'Stopped.'`) |
| `chat.question` | `replyTo, turnId, runId, text` | agent returned `waiting` |
| `chat.error` | `replyTo, turnId, code, message` | error after acceptance (`CHAT_TIMEOUT`, `FIREWALL_UNAVAILABLE`, `INTERNAL_ERROR`, …) |
| `ticket.update` | `replyTo?, ticketId, update{ticket, steps, notice?{stepIndex, code:'tx_not_for_ticket', txHash}}` | subscribe snapshot and each change |
| `ticket.unsubscribed` | `replyTo, ticketId` | `ticket.unsubscribe` |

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
| `HTTP_HOST` | `127.0.0.1` | listen host |
| `HTTP_PORT` | `8787` | listen port (REST + WS) |
| `HTTP_ALLOWED_ORIGINS` | `''`, **required** by server.ts | comma-separated CORS / WS Origin allow-list |
| `HTTP_TRUST_PROXY` | `false` | Express `trust proxy` = 1 |
| `AUTH_SIWE_DOMAIN` | **required** | SIWE domain checked by `verifySiweMessage`, returned by `/auth/nonce` |
| `AUTH_CHAIN_IDS` | **required** | comma-separated sign-in chain ids |
| `AUTH_RPC_URL` | **required** | RPC for smart-account signature verification |
| `AUTH_SESSION_TTL_MS` | 12 h (max 7 d) | session token TTL (`Auth` class default would be 15 min) |
| `AUTH_MAX_FAILED_LOGINS` | 3 | read from `process.env` in server.ts |
| `AUTH_LOCKOUT_MINUTES` | 15 | read from `process.env` in server.ts |
| `CHAT_AGENT_MODULE` | `../agents/openai-sdk/src/chat-runtime.ts` (relative to core/) | agent runtime module |
| `CHAT_MAX_TEXT_CHARS` | 8000 (max 60 000) | `chat.send` text limit |
| `CHAT_RUN_TIMEOUT_MS` | 180 000 | per-turn timeout → `CHAT_TIMEOUT` |
| `CHAT_MAX_RUNS_PER_USER` | 2 (max 20) | concurrent turns per user |
| `CHAT_MAX_PENDING_FIREWALL` | 8 (max 100) | concurrent firewall checks → `CHAT_OVERLOADED` |
| `FIREWALL_MAX_MESSAGE_BYTES` | 4 MiB | WS `maxPayload` |
| `RPC_URL_1` | unset | mainnet RPC for ENS in the resolve step (`ensLookup` null if unset) |
| `CHAT_CLIENT_URL`, `CHAT_CLIENT_KEY`, `CHAT_CLIENT_USER`, `CHAT_CLIENT_PASSWORD` | see §4.11 | chat-client.ts only |
| `API_URL` | `http://127.0.0.1:8787` | get-session-token.ts only |

Config objects passed through from other modules (`config.execution`, `config.log`, firewall config) are documented by those modules.

## 6. Interactions with other modules

### 6.1 Lifecycle of one `chat.send`

1. **Socket auth (once per socket).** `auth` → `Dispatcher#authenticateConnection` → `Auth.authenticate(token,['user'])` → `Connection.setSession` (expiry timer) → `SessionSockets.add`.
2. **Per message.** Rate check → `ClientEnvelope` → handler lookup → `Auth.authenticate(token, ['user'])` again, which catches logout and expiry. `schema.parse` (uuid; text trimmed, 1..max; strict, so no `userId` field is possible).
3. **Handler.** `chat.handlers` calls `ChatService.send(session.userId, chatSessionId, text, emit, session.address)`. Identity comes from the session only.
4. **Pre-accept checks.** These throw and become an `error` frame:
   - `sessions.assertOwner` (app DB `agent_sessions.user_id`)
   - text length
   - `runs.listActive(userId).length < maxRunsPerUser`
   - `firewallReady()`
   - `#pendingFirewall < maxPendingFirewall`
   - `RunRegistry.start(userId, chatSessionId, turnId)`, the per-chat lock (`CHAT_BUSY`)
5. **Accepted.** Emits `chat.accepted{turnId}`. `signal = AbortSignal.any([stopSignal, AbortSignal.timeout(runTimeoutMs)])`.
6. **Firewall** (core/src/firewall). Emits `chat.status{firewall}`, then `firewall.run({userId, sessionId: chatSessionId, prompt: text, source:'USER', promptId: turnId})`. The firewall stores placeholder mappings in the vault scoped to (user, chat). The call cannot be interrupted. If `signal.aborted` afterwards → `#emitAborted`. BLOCK / `blocked` / null sanitized prompt → `chat.blocked` (the raw text is never forwarded). SUSPICIOUS → `chat.warning`. A thrown `FirewallError` → `chat.error FIREWALL_UNAVAILABLE`.
7. **Agent turn** (agents/openai-sdk via the `ChatAgentRuntime` port). `runtime.handle(sanitizedPrompt, {userId, chatSessionId, turnId, firewall:{verdict, traceId}, walletAddress}, {signal, onEvent})`. Each `ChatEvent` → `chat.status`. During the turn, each tool call goes through `ReferenceGate.resolveArgs` (placeholder → `Resolver.call` → vault `findMappingsByName` + `recordResolutions` (`tool_resolutions`), ENS for `ethereum_name` → `findResolutions` → real value). Tool output goes through `ReferenceGate.maskOutput` (real values → the placeholders the model already knows). The model only ever sees placeholders.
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

- `ticket.subscribe` → `ExecutionService.getTicket(id, hostContextOf(session))` (core/src/execution) → `ExecutionEvents.subscribe(id, cb)`. Changes come from service calls and the background watcher (`execution.watcher`, started after listen). Each change → `ticket.update`. The subscription ends on a terminal status, on unsubscribe, or on socket close (`Connection.dispose`).
- Approve / submit step / reject: HTTP `/execution/*` → `createExecutionRequestHandler` with the same Bearer session.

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
| ACCOUNT_LOCKED, CHAT_TOO_MANY_RUNS, TOO_MANY_UPLOADS, TOO_MANY_SUBSCRIPTIONS | 429 | various |
| INTERNAL_ERROR | 500 | fallback |
| FIREWALL_UNAVAILABLE, CHAT_OVERLOADED, SERVER_SHUTTING_DOWN, UPLOAD_CAPACITY | 503 | various |
| RATE_LIMITED, INVALID_MESSAGE, NOT_AUTHENTICATED, UNKNOWN_TYPE, ALREADY_AUTHENTICATED | (WS only) | Dispatcher |
| CHAT_TIMEOUT | (`chat.error` only) | ChatService |
| REFERENCE_NOT_RESOLVED, REFERENCE_NOT_FOUND | returned to the model, not to the client | ReferenceGate |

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

## 9. Notes & observations

- **Stale registry comment.** [cancel_prompt.registry.ts](../../core/src/http/services/cancel_prompt.registry.ts) still describes "the future chat.send handler" calling `orchestrator.handle(...)`, and server.ts says "(later) the chat handler". `ChatService.send` already uses the registry.
- **Two "run ids".** `chat.accepted.turnId` is the `RunRegistry` id, which `/chat/runs/:runId` expects. `chat.answer.runId` / `chat.question.runId` is the agent's `agent_runs.id`, a different value. Passing the latter to `/chat/runs/:runId` returns 404.
- **Shutdown error code.** `RunRegistry.start` throws a plain `Error` during shutdown, so a `chat.send` or `chat.cancel` (waiting case) at that moment returns `error INTERNAL_ERROR` (500), not a 503.
- **Cancel result ignored.** `ChatService.cancel` returns `{cancelled:'turn'}` without checking the `StopResult` (e.g. `shutting_down`).
- **No cleanup of finished runs.** Finished runs in `RunRegistry` are never evicted (stated in a code comment). Failure counters in `Auth.#failures` that never reached a lock (`lockedUntil = 0`) are also never swept; they are removed only by a successful login.
- **Uploads are not connected to chat.** `UploadStore.take` is never called anywhere in `core/src` or `agents/`. `chat.send`'s schema has no upload field, and no frontend code references `uploadId`. Uploads can be stored but never consumed.
- **JSON-typed uploads.** `express.json()` is mounted globally before `/chat/uploads`. An upload sent with `Content-Type: application/json` is therefore handled by the JSON parser (32 KB limit) rather than `express.raw`. This follows from the middleware order and is not handled explicitly.
- **Unused exports.** `Auth.issueAgentToken`, `Auth.withAuth`, `toResolutionContext` and `hashPassword` are not used anywhere in `core/src` or `agents/openai-sdk/src`; only tests use them. The server never issues agent tokens, although `/auth/me` accepts them.
- **Lockout settings bypass config.** `AUTH_MAX_FAILED_LOGINS` and `AUTH_LOCKOUT_MINUTES` are read from `process.env` in server.ts, not through `loadConfig`/`EnvSchema` like the other settings.
- **Default TTL mismatch.** `Auth` defaults `sessionTtlMs` to 15 min. The server passes `AUTH_SESSION_TTL_MS`, which defaults to 12 h.
- **Duplicated checks.**
  - The text length is checked by the `chat.send` zod schema (after trim) and again in `ChatService.send`.
  - Policy bodies are parsed by `validateBody` and again inside `policy.service`.
  - The `BEARER` regex is defined in both app.ts and middleware/authenticate.ts.
- **Placement of `hostContextOf`.** It lives in `ws/handlers/ticket.handlers.ts` but is imported by app.ts for `/execution`.
- **Phonebook scoping.** `PhonebookService` is created inside `createApp` instead of being injected. Contacts are scoped per user, but blocked entries are scoped per (user, wallet). `walletIdOf` falls back to `'*'`, though `authenticate` always sets a session address.
- **Repository comments vs auth.** In `chat-history.repository.ts` and `transaction-history.repository.ts`, `userId` is commented as "lowercase wallet address". `Auth` issues random UUID user ids.
- **Migration number mismatch.** Comments in chat-sessions.ts and delete-chat-history refer to the ownership column as "migration 15". chat-sessions.test.ts checks migration **22** `agent_chat_ownership`.
- **Protocol comment vs code.** protocol.ts lists the order as "chat.status*, optional chat.warning". In the code, `chat.warning` comes after the `firewall` status and before the agent statuses.
- **Mask vs rehydrate.** `maskOutput` skips `number`-tagged values and values shorter than 6 characters. `createRehydrator` restores all USER-source mappings, including numbers. Masking maps resolved values back to the *source* placeholder (`<Placeholder_Eth_name1>`), not to `<ResolvedN>`.
- **Execution handler options.** `createExecutionRequestHandler` is given no `allowedOrigins`, so its own CORS headers are never set. CORS for `/execution` comes only from the app-level `cors()` middleware, which runs first.
- **Redundant DB call.** server.ts calls `getDb()` after `initDatabase()` "to open (and migrate)", though `initDatabase()` already did so.
- **Unclear from code.** Exactly how the `ws` library reports a frame over `maxPayload` (close code/reason) is not set in this module.
