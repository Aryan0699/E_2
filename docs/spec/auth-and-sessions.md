# Authentication, sessions and policy unlock

Verified against branch `single_agent_and_planner_agent` at `05869e8` (2026-12-01). Source: `core/src/auth.ts`, `core/src/users/database.ts`, `core/src/http/controllers/auth.controller.ts`, `core/src/http/routes/auth.routes.ts`, `core/src/http/middleware/{authenticate,require-policy-unlock}.ts`, `core/src/http/ws/{ws-server,connection,dispatcher,session-sockets}.ts`, `core/src/http/server.ts`. The overview in [http-chat.md](http-chat.md) links here for auth internals; Autopay secrets are in [autopay.md](autopay.md).

## 1. Purpose & scope

Two-factor-style login: (1) username + password (scrypt, lockout), then (2) a SIWE wallet signature. The result is an opaque bearer **session token** carrying `Session { authSessionId, userId, address, accountType, chainId, actor, expiresAt }`. Everything downstream (REST, WebSocket, MCP host identity, vault scope, policy lookup) takes user, wallet and chain from this verified session, never from request bodies or model output.

| File | Lines | Role |
|---|---:|---|
| [auth.ts](../../core/src/auth.ts) | 428 | `Auth` class: signup, login, nonce, SIWE sign-in, token issue/authenticate/revoke, policy unlock, scrypt, `InMemoryUserStore`, `InMemorySessionStore` |
| [users/database.ts](../../core/src/users/database.ts) | 116 | `DbUserStore` (`users`, `user_wallets`) and `DbSessionStore` (`auth_sessions`) used by the server |
| [http/controllers/auth.controller.ts](../../core/src/http/controllers/auth.controller.ts) | 94 | Body schemas and handlers |
| [http/routes/auth.routes.ts](../../core/src/http/routes/auth.routes.ts) | 28 | `/auth/*` |
| [http/middleware/authenticate.ts](../../core/src/http/middleware/authenticate.ts) | 19 | `Authorization: Bearer <[A-Za-z0-9_-]+>` guard |
| [http/middleware/require-policy-unlock.ts](../../core/src/http/middleware/require-policy-unlock.ts) | 10 | Guard for policy writes |
| [http/ws/ws-server.ts](../../core/src/http/ws/ws-server.ts) | 117 | Upgrade, Origin check, 5 s auth timeout, heartbeat |
| [http/ws/connection.ts](../../core/src/http/ws/connection.ts) | 109 | Per-socket session, expiry timer, 30 msgs/10 s limit, 1 MiB backpressure cap |
| [http/ws/dispatcher.ts](../../core/src/http/ws/dispatcher.ts) | 138 | Pipeline with per-message re-authentication |
| [http/ws/session-sockets.ts](../../core/src/http/ws/session-sockets.ts) | 32 | authSessionId to sockets, to close sockets on logout |

## 2. Implemented behaviour

### 2.1 Stores: not purely in-memory any more

The handover/older docs describe an in-memory `UserStore`. Current wiring (server.ts:107-115): `Auth` is built with `users: new DbUserStore()` and `sessions: new DbSessionStore()`, both in the encrypted (SQLCipher) app DB. **User accounts, linked wallets and session tokens survive a restart.** `AUTH_SESSION_TTL_MS` is documented as "a persistent login ... across browser and server restarts". The in-memory classes are the defaults for tests/scripts only.

Still **in memory only** (lost on restart, single process): SIWE nonces (`#nonces`), password-step login tokens (`#logins`), failed-login counters and lockouts (`#failures`), policy-unlock deadlines (`#policyUnlocks`).

### 2.2 Login flow

| Step | Route | Detail |
|---|---|---|
| Sign up | `POST /auth/signup` `{username 3-32 [A-Za-z0-9_.-], password 8-256}` | username trimmed + lowercased; `randomUUID` user id; password stored as `scrypt$<salt b64>$<hash b64>` (16-byte salt, 64-byte key, Node scrypt **default cost** N=16384, r=8, p=1; no pepper). 201 `{userId, username}`. Reveals `USERNAME_TAKEN` (409) |
| Password login | `POST /auth/login` `{username, password}` (no length rule) | verifies against stored hash or a `DUMMY_HASH` for unknown users (timing equalisation); returns `userId`, `loginToken` (32 random bytes b64url, TTL 5 min, single use), linked wallets |
| Nonce | `GET /auth/nonce` | `generateSiweNonce`, TTL 5 min; response `{nonce, domain, chainIds}` |
| SIWE | `POST /auth/siwe` `{loginToken, message<=4096, signature, accountType: eoa|simple|kernel}` | consumes the login token and the nonce **before** verification (no retry of a signature); chain must be in `AUTH_CHAIN_IDS`; viem `verifySiweMessage` checks domain, nonce, address, expiry and signature (EOA offline; EIP-1271/6492 via `AUTH_RPC_URL` for smart accounts); wallet is linked to the user on first use (`WALLET_TAKEN` 409 if owned by another user; `user_wallets.address` is the primary key) |
| Session | response `{token, userId, expiresAt, address, chainId, accountType}` | token = 32 random bytes b64url, `actor:'user'`, TTL `AUTH_SESSION_TTL_MS` (default 12 h, max 7 d); `Cache-Control: no-store` |
| Me / logout | `GET /auth/me` (user or agent), `POST /auth/logout` (user) | logout deletes every token with that `authSessionId` and its policy unlock, and closes live sockets with `SESSION_ENDED` |

`accountType` is **client-supplied** and not verified against the signature scheme beyond what viem does; it is used for the account type recorded on the session.

### 2.3 Lockout

`#checkPassword` (auth.ts:301): per-username counter in memory, `AUTH_MAX_FAILED_LOGINS` (default 3) wrong passwords lock the username for `AUTH_LOCKOUT_MINUTES` (default 15); locked usernames get `ACCOUNT_LOCKED` (429) **before** any hash check. Lockout state is keyed by the username string (or `userId` for unknown users on policy unlock), applies equally to login and policy unlock, and is cleared on success or by the sweep. Unknown usernames also accumulate counters, so locking is not an oracle for existence, but the `USERNAME_TAKEN` response is.

### 2.4 Actors and agent tokens

`Actor = 'user' | 'agent'`. `Auth.issueAgentToken(userToken)` mints an `agent` token (TTL min(session expiry, 10 min)) tied to the same `authSessionId`. **It is not called anywhere in production code** (only `auth.ts:259`; tests/scripts); the in-process agent receives identity through `ChatHost`/MCP host env, not a bearer token. REST routes that mutate state use `authenticate(auth, ['user'])`; `/auth/me` also admits `agent`. Autopay, phonebook, policy, execution, upload, history and every WS handler are `user` only.

### 2.5 Authenticate guard

`Auth.authenticate(token, allowed)` (auth.ts:272): sweep (at most every 60 s) then `sessions.get(token)`; missing gives `TOKEN_INVALID` (401); expired deletes the row and gives `TOKEN_EXPIRED`; wrong actor gives `ACTOR_NOT_ALLOWED` (403). Expired rows are kept 1 h (`EXPIRED_TOKEN_GRACE_MS`) so clients see `TOKEN_EXPIRED` rather than `TOKEN_INVALID`. Tokens are looked up **by plaintext value**: `auth_sessions.token` stores the raw bearer token (the only protection is the SQLCipher app DB).

### 2.6 WebSocket authentication (`/ws`)

1. Upgrade: path must be `/ws`; if an `Origin` header is present it must be in `HTTP_ALLOWED_ORIGINS` (403 otherwise); a missing Origin is **allowed** (non-browser clients).
2. The socket must send `{id,type:'auth',payload:{token}}` within 5 s or is closed (code `UNAUTHORIZED`). The token is **not** in the URL. Token must be a `user` token. One identity per connection (`ALREADY_AUTHENTICATED` otherwise).
3. Every later message is re-authenticated (`auth.authenticate(token, handler.allowed)`), so logout/expiry take effect on an open socket; `TOKEN_INVALID`/`TOKEN_EXPIRED` close the connection; failed `auth` closes it.
4. Server closes the socket at `session.expiresAt` (timer set at authentication) and on logout (`SessionSockets.closeSession`).
5. Limits: fixed-window 30 messages / 10 s per connection (`RATE_LIMITED` error, connection stays open), binary frames close the socket, `maxPayload = FIREWALL_MAX_MESSAGE_BYTES`, `perMessageDeflate` off, 1 MiB `bufferedAmount` cap, heartbeat 30 s, per-connection subscription caps (20 workflow, 20 trace).

### 2.7 Policy password unlock

`POST /policy/unlock {password}` (user token) re-checks the account password through `#checkPassword` (shares lockout counters with login) and stores `policyUnlocks[authSessionId] = min(session.expiresAt, now + 5 min)`. **Fixed deadline**: later policy saves do not extend it. `requirePolicyUnlock` (middleware) is applied to `PUT /policy` and `PUT /policy/across-wallets`; otherwise `POLICY_PASSWORD_REQUIRED` (423). Unlock is per auth session, in memory, cleared on logout/restart. Reads (`GET /policy`, `/policy/across-wallets`) need no unlock. See [policy.md](policy.md).

## 3. Configuration

| Env | Default | Meaning |
|---|---|---|
| `AUTH_SIWE_DOMAIN` | required to run the server | SIWE domain the signed message must carry |
| `AUTH_CHAIN_IDS` | required | chain ids allowed at sign-in; also gates Autopay chains |
| `AUTH_RPC_URL` | required | RPC for smart-account signature verification |
| `AUTH_SESSION_TTL_MS` | 43200000 (12 h), max 7 d | session lifetime |
| `AUTH_MAX_FAILED_LOGINS` | 3 | read directly from `process.env` in `server.ts:79-91` (not in `env.ts`) |
| `AUTH_LOCKOUT_MINUTES` | 15 | same |
| `HTTP_ALLOWED_ORIGINS` | none; server refuses to start if empty | CORS and WS Origin allow-list, entries must be exact origins |
| `HTTP_TRUST_PROXY` | false | `trust proxy` = 1 when true |
| `HTTP_HOST` / `HTTP_PORT` | `127.0.0.1` / 8787 | bind |

Hard-coded: login token TTL 5 min, nonce TTL 5 min, agent token TTL 10 min, policy unlock 5 min, sweep 60 s, expired-token grace 1 h (`auth.ts:131-136`).

## 4. Trust boundary

Enforced in code, outside the LLM: all identity (user id, wallet address, chain, account type) is taken from the verified session and passed to the agent as host context; the model cannot pick them. Wallet linkage is unique per address. Policy edits need a recent password re-entry in the same auth session. The model never receives bearer tokens, passwords or Autopay tokens.

## 5. Known issues / limitations / pending work

1. **No HTTP rate limiting anywhere.** No `express-rate-limit` or equivalent in `app.ts`; `/auth/login`, `/auth/signup` and `/auth/nonce` are unthrottled except for the per-username lockout. The only limiter is the per-WebSocket 30 msgs/10 s window (`connection.ts:11-12`), per connection, not per user or IP (open many sockets). `/auth/nonce` can fill `#nonces` memory until the 60 s sweep (TTL 5 min).
2. **Lockout is an account-lockout DoS and is lost on restart.** Anyone who knows a username can lock it for 15 min with 3 bad guesses (`auth.ts` `#checkPassword`); counters are in memory, so a restart resets them. The same counters are shared with policy unlock, so failed policy-unlock attempts lock login.
3. **Password hashing cost is Node's scrypt default (N=16384)**, below current recommendations; no work-factor field in the stored format (`scrypt$salt$hash`), so cost cannot be upgraded without a format change. Signup allows 8-character passwords.
4. **Session tokens are stored in plaintext** in `auth_sessions.token` (`users/database.ts:68-76`), and the same token is an unprefixed 43-character string used for REST and WS. Anyone with DB access (the MCP child shares the DB key) can take over live sessions.
5. **Origin check bypass for WS without Origin header** (`ws-server.ts:50`): non-browser clients are allowed by design, so the Origin list protects only browsers. CORS reflects only configured origins (good), but there is no CSRF-style concern because auth is bearer-header only.
6. **Nonces, login tokens, policy unlocks, lockouts are single-process memory**: not shared across instances, lost on restart (a restart invalidates in-flight logins and policy unlocks). No horizontal scaling.
7. **`accountType` is client-asserted** (`auth.controller.ts:23`, enum `eoa|simple|kernel`); it ends up in execution context. Smart-account verification relies on `AUTH_RPC_URL` availability; RPC failure returns `SIGNATURE_INVALID` (`.catch(() => false)`).
8. **`issueAgentToken` is dead in production** and agent-actor paths are therefore untested end-to-end; either remove or document intended use.
9. **Username enumeration** via `USERNAME_TAKEN` on signup (open signup, no invitation/captcha) and via `wallets` list returned by `/auth/login` only after a correct password (fine).
10. **Auth error messages** use the code as the message (`toErrorResponse`), no stack or SQL leaks; unknown errors map to generic 500 (`http/errors.ts`). `ZodError` issues (paths and messages) are returned verbatim.
11. Session TTL default 12 h with no sliding renewal or refresh; user must repeat password + SIWE. There is no "revoke all other sessions" route; logout revokes only the current `authSessionId`.
12. Pino redaction covers `prompt`, `key`, `passphrase`, `signature`, `secret` etc. only at top level and one wildcard level (`logger.ts:9-40`); tokens named `token` / `loginToken` / `password` are **not** in the redact list, and the request logger deliberately logs only method/path/status to avoid leaking them (`request-logger.ts`). Any future `logger.info({ token })` would leak.
