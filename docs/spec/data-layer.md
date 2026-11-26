# Data layer & platform: config, logging, composition root, databases, repositories

## 1. Purpose & scope

This module is the base the `core` daemon and its sibling processes are built on. It covers:

- **Configuration.** One zod schema parses `process.env` into a frozen `AppConfig`. It is cached for the whole process.
- **Logging.** A pino root logger that redacts sensitive fields.
- **Encrypted storage.** A shared SQLCipher connector whose keys live in the OS keyring. It backs **two separate encrypted SQLite databases**:
  - the **firewall vault** (`data/firewall_vault.db`). Its schema is fixed (v5) and shared with Python. It holds placeholder mappings and `tool_resolutions`.
  - the **application database** (`data/app.db`). It is migrated (25 migrations) and holds runs, execution tickets, chats, policies, the phonebook, users, aborts, and so on.
- **Repositories.** Typed data access for both databases.
- **Composition root** (`container.ts`). Wires the vault, the firewall worker and the reference resolver together.
- **Reference resolver.** Turns `<ResolvedN>` placeholders into an exact `ExecutionIntent`.
- **Dev CLIs** for inspecting and seeding the databases.

| File | Lines | Role |
|---|---|---|
| [env.ts](../../core/src/config/env.ts) | 426 | Env schema (zod), `AppConfig`, `loadConfig`/`getConfig`/`setConfig`, `ConfigError` |
| [logger.ts](../../core/src/logger/logger.ts) | 63 | pino factory with redaction; process-wide root logger |
| [container.ts](../../core/src/container.ts) | 81 | Composition root: vault container, firewall container, reference resolver |
| [sqlcipher/errors.ts](../../core/src/connectors/sqlcipher/errors.ts) | 22 | `SqlCipherConnectorError` + codes |
| [sqlcipher/index.ts](../../core/src/connectors/sqlcipher/index.ts) | 16 | Barrel |
| [sqlcipher/keyProvider.ts](../../core/src/connectors/sqlcipher/keyProvider.ts) | 90 | OS-keyring key provider, keyring account derivation |
| [sqlcipher/sqlcipher.connector.ts](../../core/src/connectors/sqlcipher/sqlcipher.connector.ts) | 176 | Opens one encrypted DB file safely (permissions, key, pragmas) |
| [db/database.ts](../../core/src/db/database.ts) | 153 | Process-wide app-DB singleton + `query`/`queryOne`/`execute`/`transaction` + LRU statement cache |
| [db/index.ts](../../core/src/db/index.ts) | 15 | Barrel |
| [db/migrations.ts](../../core/src/db/migrations.ts) | 100 | Migration runner (`schema_migrations`), `MigrationError` |
| [db/migrations/index.ts](../../core/src/db/migrations/index.ts) | 633 | `APP_MIGRATIONS` v1–v29 |
| [across-wallet-policy.repository.ts](../../core/src/repositories/across-wallet-policy.repository.ts) | 33 | User-wide (`wallet_address='*'`) limits in `user_policy_configs` |
| [chat-history.repository.ts](../../core/src/repositories/chat-history.repository.ts) | 100 | Delete one chat's history (+ optionally its transaction rows) |
| [execution-tickets/execution-tickets.repository.ts](../../core/src/repositories/execution-tickets/execution-tickets.repository.ts) | 514 | Execution tickets / steps over `execution_trxn_reference` + `trxn_status` + `simulation_results` |
| [execution-tickets/index.ts](../../core/src/repositories/execution-tickets/index.ts) | 26 | Barrel |
| [orchestrator-runs/orchestrator-runs.repository.ts](../../core/src/repositories/orchestrator-runs/orchestrator-runs.repository.ts) | 128 | Store and read orchestrator runs (`simulation_results`) |
| [orchestrator-runs/run-json.ts](../../core/src/repositories/orchestrator-runs/run-json.ts) | 56 | Safe JSON serialization for run columns |
| [orchestrator-runs/index.ts](../../core/src/repositories/orchestrator-runs/index.ts) | 14 | Barrel |
| [policy-usage.repository.ts](../../core/src/repositories/policy-usage.repository.ts) | 40 | Spending-usage interfaces + in-memory implementation |
| [tool-aborts.repository.ts](../../core/src/repositories/tool-aborts.repository.ts) | 90 | Record and list cancelled MCP tool calls |
| [transaction-history.repository.ts](../../core/src/repositories/transaction-history.repository.ts) | 181 | Read one user's execution history |
| [user-policy.repository.ts](../../core/src/repositories/user-policy.repository.ts) | 33 | Per-wallet user policy JSON |
| [vault/vault.schema.ts](../../core/src/repositories/vault/vault.schema.ts) | 166 | Create or validate the vault v5 schema |
| [vault/vault.repository.ts](../../core/src/repositories/vault/vault.repository.ts) | 364 | `VaultRepository`: placeholder allocation, resolutions, queries |
| [vault/vault.types.ts](../../core/src/repositories/vault/vault.types.ts) | 76 | Vault row and DTO types |
| [vault/vault.constants.ts](../../core/src/repositories/vault/vault.constants.ts) | 55 | Categories, prefixes, table names (on-disk contract with Python) |
| [vault/vault.errors.ts](../../core/src/repositories/vault/vault.errors.ts) | 23 | `VaultError` + codes |
| [vault/index.ts](../../core/src/repositories/vault/index.ts) | 5 | Barrel |
| [users/database.ts](../../core/src/users/database.ts) | 55 | `DbUserStore` (users, user_wallets) |
| [phonebook/database.ts](../../core/src/phonebook/database.ts) | 158 | Phonebook contacts + blocked addresses |
| [phonebook/index.ts](../../core/src/phonebook/index.ts) | 7 | Barrel (also re-exports the HTTP service and routes) |
| [reference-resolver.ts](../../core/src/reference-resolver.ts) | 185 | `ReferenceResolver`, `toBaseUnits`, `Address`, `ResolutionContext` |
| [.env.example](../../core/.env.example) | 140 | Sample env file |
| [config/phone-book.example.json](../../core/config/phone-book.example.json) | 9 | Sample static phone book (policy) |
| [config/user-configurables.example.json](../../core/config/user-configurables.example.json) | 20 | Sample static user policy |
| [tsconfig.json](../../core/tsconfig.json) | 22 | Typecheck config |
| [tsconfig.build.json](../../core/tsconfig.build.json) | 11 | Build config (emit to `dist/`) |
| [package.json](../../core/package.json) | 54 | Package metadata and npm scripts |
| [scripts/query-vault.ts](../../core/scripts/query-vault.ts) | 117 | CLI: inspect the vault or the app DB (read-only) |
| [scripts/seed-dev-data.ts](../../core/scripts/seed-dev-data.ts) | 72 | CLI: seed `contract_references` / `calculator_references` |
| [scripts/seed-test-placeholders.ts](../../core/scripts/seed-test-placeholders.ts) | 68 | CLI: seed `<Placeholder_NumberN>` rows in the vault |
| [scripts/list-aborts.ts](../../core/scripts/list-aborts.ts) | 72 | CLI: list `tool_aborts` |
| Root stray: [reference-resolver.ts](../../reference-resolver.ts) | 185 | Byte-identical copy of `core/src/reference-resolver.ts` (see §9) |
| Root stray: [auth.ts](../../auth.ts) | 173 | Older version of `core/src/auth.ts` (see §9) |

Tests are listed in §8.

---

## 2. Architecture

```
                        process.env  (core/.env via node --env-file-if-exists)
                              │
                              ▼
                   ┌─────────────────────┐   cached singleton   ┌──────────────────┐
                   │ config/env.ts       │────getConfig()──────▶│ logger/logger.ts │ getLogger()/setLogger()
                   │ EnvSchema → AppConfig│                      │ pino + redaction │
                   └─────────┬───────────┘                      └────────┬─────────┘
                             │ AppConfig                                 │ Logger
            ┌────────────────┴───────────────────────┐                  │
            ▼                                        ▼                  ▼
 ┌────────────────────────────┐          ┌────────────────────────────────────────┐
 │ db/database.ts (singleton) │          │ container.ts (composition root)        │
 │ initDatabase/getDb/close   │          │ createVaultContainer / FirewallContainer│
 │ query/queryOne/execute/txn │          │ createReferenceResolver                │
 │ LRU prepared-stmt cache    │          └──────────────┬─────────────────────────┘
 │ runMigrations(APP_MIGRATIONS)                        │
 └──────────┬─────────────────┘                         │
            │ uses                                      │ uses
            ▼                                           ▼
 ┌──────────────────────────────────────────────────────────────────────────┐
 │ connectors/sqlcipher: SqlCipherConnector + OsKeyringKeyProvider          │
 │  - mkdir 0700, file 0600, O_NOFOLLOW, realpath check                     │
 │  - key = 32 random bytes, hex, stored in OS keyring                      │
 │    service=<*_KEYRING_SERVICE>, account=sha256(lower(absPath))           │
 │  - PRAGMA cipher=sqlcipher, legacy=4, key=x'..', foreign_keys=ON,        │
 │    journal_mode=DELETE, synchronous=FULL, temp_store=MEMORY              │
 └──────────┬───────────────────────────────────────────┬───────────────────┘
            ▼                                           ▼
 ┌─────────────────────────────┐            ┌──────────────────────────────────┐
 │ APP DB  core/data/app.db    │            │ VAULT core/data/firewall_vault.db│
 │ keyring svc wallet-agent/   │            │ keyring svc input-guardrails/    │
 │   app-db/v1                 │            │   vault/v1                       │
 │ schema: 25 migrations       │            │ schema: fixed v5 (user_version)  │
 └──────────┬──────────────────┘            └──────────────┬───────────────────┘
            │ module-level fns via db/index.js             │ VaultRepository(db) instance
            ▼                                              ▼
  repositories/*.ts, users/database.ts,          repositories/vault/*
  phonebook/database.ts (+ direct SQL in         ├─ ensureVaultSchema (create or validate)
  chat/, mcp/, tools/, execution/,               ├─ resolveMappings  (firewall allocation)
  agents/openai-sdk core-db-store)               ├─ recordResolutions / findResolutions
                                                 └─ findMappingsByName / list* / queryReadOnly
                                                          ▲
                                                          │ ResolutionLookup
                                                 reference-resolver.ts (ReferenceResolver)
```

**Who owns which connection:**

| Process | App DB | Vault |
|---|---|---|
| HTTP/WS server ([server.ts](../../core/src/http/server.ts), `npm run http`) | `initDatabase()` at startup (applies migrations). The in-process chat agent runtime shares this connection | `createFirewallContainer` (writable) at startup; also served to the Python worker over `vault.resolve` RPC ([vaultBridge.ts](../../core/src/firewall/vaultBridge.ts)) |
| MCP server ([host_runtime.ts](../../core/src/mcp/host_runtime.ts)) | Opened lazily by `getDb()` on the first DB-backed tool or simulator use | Opened lazily by `createVaultContainer` (writable) on the first calculator placeholder lookup |
| Agent runtime store ([core-db-store.ts](../../agents/openai-sdk/src/adapters/core-db-store.ts)) | `initDatabase({config: loadConfig(core/.env)})`. A no-op if the host process already opened it | – |
| Python firewall, standalone (`main.py`, `check_vault.py`) | – | Opens the vault itself through `bootstrap.open_vault`, using the same keyring account derivation |
| CLIs (`db:query`, `aborts:list`, `db:seed`, `vault:seed-test`, `policy`, …) | Their own short-lived connection (read-only for the inspectors) | Their own short-lived connection |

Several processes can open the same file. Concurrency relies on SQLite file locking (rollback journal) plus `busy_timeout`.

---

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Consumers (non-test) |
|---|---|---|
| `loadConfig`, `getConfig`, `setConfig`, `ConfigError`, `AppConfig`, `LogLevel` | `config/env.ts` | `http/server.ts`, `mcp/host_runtime.ts`, `container.ts`, `db/database.ts`, `logger/logger.ts`, `firewall/firewall.service.ts`, `firewall/modelProvisioner.ts`, `orchestrator/orchestrator.ts`, `simulator/simulator.service.ts`, `mcp/mcp_tools/get_sol_code.ts`, `tools/fiat_exchange_rate.ts`, `tools/get_abi_fetch_standalone.ts`, `agents/openai-sdk/src/adapters/core-db-store.ts`, scripts (`list-aborts`, `orchestrate`, `policy`, `query-vault`, `run-firewall`, `seed-test-placeholders`, `simulate`, `test-blocked-contacts`) |
| `createLogger`, `getLogger`, `setLogger`, `Logger` | `logger/logger.ts` | Nearly every core component (`chat/*`, `execution/*`, `firewall/*`, `http/*`, `mcp/host_runtime.ts`, `orchestrator/*`, `simulator/*`, connector, vault, db), `core-db-store.ts`, scripts |
| `createVaultContainer`, `createFirewallContainer`, `VaultContainer`, `FirewallContainer`, `createSimulatorContainer` (re-export) | `container.ts` | `http/server.ts` (firewall), `mcp/host_runtime.ts` (vault), scripts `query-vault`, `run-firewall`, `seed-test-placeholders` |
| `createReferenceResolver` | `container.ts` | **No caller in the repo** |
| `SqlCipherConnector`, `OsKeyringKeyProvider`, `keyringAccountForPath`, `legacyKeyringAccountForPath`, `KeyProvider`, `SqliteDatabase`, `SqliteStatement` | `connectors/sqlcipher` | `container.ts`, `db/*`, vault repo/schema, `core-db-store.ts` (types/`KeyProvider`), `test/helpers.ts` |
| `initDatabase`, `getDb`, `closeDatabase`, `query`, `queryOne`, `execute`, `transaction`, `SqlParams`, `RunResult` | `db/index.ts` | All app-DB repositories; also direct SQL in `chat/chat-sessions.ts`, `execution/record-prepared-run.ts` (`transaction`), `mcp/host_runtime.ts`, `mcp/mcp_tools/reference_calculator.ts`, `tools/contract_reference.ts`, `http/server.ts`, `agents/openai-sdk/src/adapters/core-db-store.ts`, scripts |
| `runMigrations`, `MigrationError`, `APP_MIGRATIONS`, `Migration` | `db/index.ts` | `db/database.ts`; tests |
| `acrossWalletPolicyStore`, `AcrossWalletPolicyStore`, `ALL_WALLETS_KEY` | across-wallet-policy | `http/server.ts`, `http/services/policy.service.ts` (type), `scripts/policy.ts` |
| `chatHistoryRepository`, `ChatHistoryRepository` | chat-history | `http/app.ts`, `http/controllers/delete_chat_history.controller.ts` |
| `executionTicketStore`, `createExecutionTicket`, ticket/step fns, `ExecutionTicketError` | execution-tickets | `http/server.ts` & `mcp/host_runtime.ts` (`executionTicketStore`), `execution/record-prepared-run.ts` (`createExecutionTicket`) |
| `saveOrchestratorRun`/`saveSimulationResult`, `getOrchestratorRun`/`getSimulationResult`, `listOrchestratorRunsForUser`/`listSimulationResultsForUser`, `OrchestratorRunRecord` | orchestrator-runs | `execution/record-prepared-run.ts`, `mcp/host_runtime.ts`, `mcp/mcp_tools/simulate_transaction.ts`, `mcp/mcp_tools/simulation_result.ts` (type) |
| `toJsonString` | orchestrator-runs/run-json | `orchestrator/orchestrator.trace.ts`, execution-tickets repo |
| `TransactionHistoryReader`, `PolicyUsageRepository`, `SpendingKey`, `InMemoryPolicyUsageRepository` | policy-usage | `policy/index.ts` (re-exports all), `policy/batch-limits.ts`, `policy/post-policy.ts`, `orchestrator/adapters/policy-engine.adapter.ts` |
| `recordToolAbort`, `listToolAborts` | tool-aborts | `mcp/define_tool.ts` (record), `scripts/list-aborts.ts` (list) |
| `transactionHistoryRepository`, `TransactionHistoryRepository` | transaction-history | `http/app.ts`, `http/controllers/transaction_history.controller.ts` |
| `userPolicyStore`, `UserPolicyStore` | user-policy | `http/server.ts`, `http/services/policy.service.ts`, `scripts/policy.ts` |
| `VaultRepository`, `ensureVaultSchema`, `VaultError`, constants (`SOURCES`, `CATEGORIES`, `PLACEHOLDER_PREFIX`, …), types | repositories/vault | `container.ts`, `firewall/{firewall.service,protocol,types,vaultBridge}.ts`, `chat/{reference-gate,rehydrate,vault-resolver}.ts`, `tools/calculator_relational.ts` (`PLACEHOLDER_PREFIX`), `reference-resolver.ts`, `auth.ts` (`Source`), `scripts/query-vault.ts` |
| `DbUserStore` | users/database | `http/server.ts` |
| phonebook functions | phonebook/database | `http/services/phonebook.service.ts`, `scripts/test-blocked-contacts.ts` |
| `phonebook/index.ts` barrel | phonebook | **Not imported anywhere** |
| `ReferenceResolver`, `toBaseUnits`, `ReferenceResolverError` | reference-resolver | Only `container.ts` (unused factory) and tests |
| `Address`, `ResolutionContext` (types) | reference-resolver | `auth.ts`, `users/database.ts` |

### 3b. Imports from other modules

| From | What | Used by |
|---|---|---|
| `firewall/index.js` | `InputFirewall` | `container.ts` |
| `simulator/simulator.service.js` | `createSimulatorContainer`, `SimulatorContainer` (re-exported) | `container.ts` |
| `domain/execution-ticket.js` | `canTransition`, `isExecutionTicketStatus`, `isExpired`, `isTerminal`, ticket types | execution-tickets repo |
| `orchestrator/index.js` | `HostContext`, `OrchestratorRun`, `HostOnlyRecord`, `OrchestratorResult`, `safeReasonCode` | execution-tickets, orchestrator-runs repos |
| `orchestrator/simulation-summary.js`, `orchestrator/orchestrator.result.js` | `SimulationSummary`, `StepPlan` | execution-tickets repo |
| `execution/execution.types.js` | `ExecutionTicketStore` interface | execution-tickets repo |
| `domain/transaction-request.js` | `TransactionRequest` | execution-tickets repo |
| `simulator/index.js` | `ExecutionIntent`, `SimulationReport` | orchestrator-runs repo |
| `policy/index.js` | `parseUserConfigurables`, `parseAcrossWalletLimits` + types | user-policy, across-wallet-policy repos |
| `auth.js` | `UserRecord`, `UserStore` | users/database |
| `http/services/phonebook.service.js`, `http/routes/phonebook.routes.js` | re-exported | phonebook/index |
| `mcp/mcp_tools/reference_calculator.js` | `parseVaultNumber` | scripts/seed-test-placeholders |
| npm | `zod`, `pino`, `pino-pretty` (dev), `@napi-rs/keyring`, `better-sqlite3-multiple-ciphers` | — |

---

## 4. Per-file reference

### 4.1 `config/env.ts`

Purpose: the central config reader. Every env var is parsed and validated once into a frozen `AppConfig`.

**Internal helpers**
- `CORE_ROOT`: the `core/` absolute path, computed from `import.meta.url` (two directories up). It resolves the same way from `src/config` and `dist/config`.
- `absolutePath(fallback)`: zod `string().min(1)` → `path.resolve(CORE_ROOT, value)`. It uses `.prefault(fallback)`, so the default also passes through the transform and becomes absolute.
- `positiveInt`: `z.coerce.number().int().positive()`. `port` is `positiveInt.max(65535)`.
- `httpUrl`: `z.string().url()` refined to start with `http://` or `https://`.
- `isHttpUrl(value): boolean`: `new URL()` with protocol `http:` or `https:`, or false.
- Constants: `PASSTHROUGH_PREFIX='INPUT_GUARDRAILS_'`, `RPC_URL_ENV=/^RPC_URL_([1-9][0-9]*)$/`, `MODEL_PATH_ENV='INPUT_GUARDRAILS_MODEL_PATH'`.

**`EnvSchema`.** A `z.object` with a `superRefine`:
- `ORCHESTRATOR_LOG_RAW=true` combined with `NODE_ENV=production` produces an issue.
- If `SIMULATOR_ENABLED`, both `SIMULATOR_FORK_URL` and `SIMULATOR_CHAIN_ID` are required.

The full variable table is in §5.3.

**Types**
- `LogLevel`: `'trace'|'debug'|'info'|'warn'|'error'|'fatal'`.
- `AppConfig`: read-only sections `nodeEnv`, `log{level,pretty,fd:1|2}`, `appDb{path,keyringService,busyTimeoutMs,statementCacheSize}`, `vault{dbPath,keyringService,busyTimeoutMs}`, `firewall{projectDir,pythonBin,workerModule,preloadModel,startupTimeoutMs,requestTimeoutMs,shutdownTimeoutMs,vaultRpcTimeoutMs,maxMessageBytes,model{autoDownload,downloadModule,revision,downloadTimeoutMs,path},passthroughEnv}`, `orchestrator{logRaw}`, `execution{ticketTtlMs,confirmations,receiptTimeoutMs,rpcTimeoutMs,rpcUrls}`, `tools{httpTimeoutMs}`, `http{host,port,allowedOrigins,trustProxy}`, `auth{siweDomain,chainIds,rpcUrl,sessionTtlMs}`, `chat{agentModule,maxTextChars,runTimeoutMs,maxRunsPerUser,maxPendingFirewall}`, `simulator{enabled,anvilBin,forkUrl,chainId,forkBlockNumber: bigint|undefined,host,port,startupTimeoutMs,shutdownTimeoutMs,pollIntervalMs,rpcTimeoutMs,rpcRetryCount,receiptTimeoutMs,receiptPollIntervalMs,timeoutMs,maxRestarts,restartWindowMs,restartBackoffMs,maxSessions,sessionWaitMs,sessionTimeoutMs}`.

**`class ConfigError extends Error`**
- `constructor(readonly issues: string[])`.
- The message is `"Invalid configuration:\n  - …"`, one line per issue. `name='ConfigError'`.

**`loadConfig(env = process.env): AppConfig`**
1. Runs `EnvSchema.safeParse(env)`. On failure it throws `ConfigError` with entries of the form `"<path>: <message>"` (`(root)` when the path is empty).
2. Scans every `RPC_URL_<n>` key. Empty or undefined values are skipped. An invalid chain id or a non-http(s) URL records an issue. If any issue was recorded, it throws `ConfigError(rpcIssues)`. Otherwise it builds `execution.rpcUrls[chainId] = url`.
3. Copies every `INPUT_GUARDRAILS_*` key (any value) into `firewall.passthroughEnv`.
4. `firewall.model.path`: when `INPUT_GUARDRAILS_MODEL_PATH` is non-empty, `path.resolve(FIREWALL_PROJECT_DIR, value)`; otherwise `undefined`.
5. `chat.agentModule = path.resolve(CORE_ROOT, CHAT_AGENT_MODULE)`.
6. `simulator.forkBlockNumber`: `undefined` for `'latest'`, otherwise `BigInt(value)`.
7. `log.fd`: 1 for `stdout`, 2 for `stderr`.
8. Returns `Object.freeze(...)`. Only the top level, `rpcUrls` and `passthroughEnv` are frozen; the other nested objects are not.

Side effects: none (pure). Throws `ConfigError`.

- **`getConfig(): AppConfig`** caches `loadConfig()` in the module-level variable `cached` on first call.
- **`setConfig(config | null): void`** replaces or clears the cache. It is called by `http/server.ts` and `mcp/host_runtime.ts` after they build config themselves.

### 4.2 `logger/logger.ts`

- **`REDACT_PATHS`**: `prompt`, `sanitized_prompt`, `sanitizedPrompt`, `placeholder_value`, `normalized_value`, `key`, each also as `*.<name>`. They are censored to `'[REDACTED]'`.
- **`interface LoggerOptions`**: `service?: string` (default `'core'`) and `fd?: 1|2` (default `config.fd`).
- **`createLogger(config: AppConfig['log'], options?): Logger`**: builds pino with `level`, `base:{service}`, ISO timestamps and redaction.
  - When `config.pretty`, it uses the `pino-pretty` transport (destination fd, colorize, `SYS:HH:MM:ss.l`, ignoring pid/hostname). This needs the `pino-pretty` devDependency and runs a worker thread.
  - Otherwise it uses `pino.destination({fd, sync:false})` (asynchronous writes, so callers `flush()` before exiting).
- **`getLogger(): Logger`**: a lazy process-wide root built from `getConfig().log`. Can throw `ConfigError` through `getConfig`.
- **`setLogger(logger | null)`**: replaces or clears the root.
- Re-exports `type Logger` from pino.

### 4.3 `container.ts`

**Interfaces**
- `VaultContainer { connector: SqlCipherConnector; vault: VaultRepository; close(): void }`
- `FirewallContainer extends VaultContainer { firewall: InputFirewall; close(): Promise<void> }`
- `ContainerOptions { readonly?: boolean; keyProvider?: KeyProvider }`

**`createVaultContainer(config, logger, options?): VaultContainer`**
1. Key provider: `options.keyProvider`, or `new OsKeyringKeyProvider(config.vault.keyringService, keyringAccountForPath(dbPath), [legacyKeyringAccountForPath(dbPath)])`.
2. Builds a `SqlCipherConnector` with `{path: vault.dbPath, busyTimeoutMs, name:'vault', readonly}` and calls `open()`.
3. Calls `ensureVaultSchema(db, logger, {readonly})`. On error it closes the connector and rethrows.
4. Returns `{connector, vault: new VaultRepository(db, logger), close}`.

Side effects: file and directory creation (writable mode), a keyring read or write, schema creation on an empty DB. Throws `SqlCipherConnectorError` or `VaultError`.

**`createFirewallContainer(config, logger, options?): FirewallContainer`**
- Always opens the vault writable, whatever `options.readonly` says.
- Builds `new InputFirewall({config: config.firewall, logLevel: config.log.level, vault, logger})`. That component spawns the Python worker; see the firewall spec.
- `close()` awaits `firewall.close()` and then closes the vault, even if the firewall close throws.

**`createReferenceResolver(vault, tokens): ReferenceResolver`**: returns `new ReferenceResolver(vault, tokens)`. Unused (§9).

Also re-exports `createSimulatorContainer` and `SimulatorContainer` from the simulator.

### 4.4 `connectors/sqlcipher/errors.ts`

- `type SqlCipherErrorCode`: `UNSAFE_VAULT_PATH | VAULT_KEY_MISSING | INVALID_VAULT_KEY | KEYRING_ACCESS_FAILED | KEYRING_ROUNDTRIP_FAILED | VAULT_WRONG_KEY_OR_NOT_ENCRYPTED | VAULT_ENCRYPTION_INIT_FAILED | VAULT_NOT_OPEN | VAULT_NOT_FOUND | VAULT_DIAGNOSTICS_FAILED`.
- `class SqlCipherConnectorError extends Error`: `constructor(readonly code, options?: {cause})`. The message equals the code. `name='SqlCipherConnectorError'`.

### 4.5 `connectors/sqlcipher/index.ts`

A barrel. It re-exports the errors, `OsKeyringKeyProvider`, `keyringAccountForPath`, `legacyKeyringAccountForPath`, `vaultKeyringAccount`, `VAULT_KEY_BYTES`, `KeyProvider`, `SqlCipherConnector` and the connector types.

### 4.6 `connectors/sqlcipher/keyProvider.ts`

- `VAULT_KEY_BYTES = 32`.
- `interface KeyProvider { getOrCreateKey({allowCreate}): Buffer }`. Creating a key is allowed only when the DB file does not exist yet.
- **`keyringAccountForPath(absPath): string`**: SHA-256 hex of `absPath.toLowerCase()` (UTF-8). It matches Python `bootstrap.open_vault`, which computes `sha256(str(path.absolute()).lower())`.
- **`legacyKeyringAccountForPath(absPath): string`**: SHA-256 hex of the path without lowercasing. Only read, as a fallback.
- `vaultKeyringAccount`: a `@deprecated` alias of `keyringAccountForPath`.

**`class OsKeyringKeyProvider implements KeyProvider`**
- `constructor(service, account, legacyAccounts = [])` creates `@napi-rs/keyring` `Entry(service, account)`. Legacy accounts equal to `account` are filtered out.
- **`getOrCreateKey({allowCreate}): Buffer`**:
  1. Reads the current entry. If it is empty, it walks the legacy entries: the first non-null legacy value is copied to the current entry and re-read. A mismatch throws `KEYRING_ROUNDTRIP_FAILED`. The legacy entry is kept.
  2. Any non-connector exception thrown while reading becomes `KEYRING_ACCESS_FAILED` (with the cause).
  3. If nothing is stored: when `!allowCreate` it throws `VAULT_KEY_MISSING`. Otherwise it generates 32 random bytes, stores them as 64-char hex and re-reads. A set or get failure throws `KEYRING_ACCESS_FAILED`; a mismatch throws `KEYRING_ROUNDTRIP_FAILED`.
  4. The stored value must match `/^[0-9a-f]{64}$/i`, or it throws `INVALID_VAULT_KEY`.
  5. Returns `Buffer.from(hex,'hex')`.
- Side effects: reads and writes the OS credential store (Secret Service, Keychain or Windows Credential Manager). There is no environment-variable or plaintext fallback.

### 4.7 `connectors/sqlcipher/sqlcipher.connector.ts`

- Types: `SqliteDatabase = Database.Database` and `SqliteStatement = Database.Statement<unknown[]>` (better-sqlite3-multiple-ciphers).
- `SqlCipherConnectorOptions { path (absolute); keyProvider; busyTimeoutMs; name?; readonly? }`.
- `SqlCipherDiagnostics { cipher; schemaVersion; tables: string[]; databaseMode; directoryMode }`.
- Constants: `DIR_MODE=0o700`, `FILE_MODE=0o600`.

**`class SqlCipherConnector`.** Owns one connection to one file.
- `constructor(options, logger)` throws `UNSAFE_VAULT_PATH` if the path is not absolute. The logger child carries `{module:'connector.sqlcipher', db: name ?? basename}`.
- `get isOpen: boolean`.
- `get db: SqliteDatabase` throws `VAULT_NOT_OPEN` if the connection is not open.
- **`open(): SqliteDatabase`**. Idempotent (returns the existing handle). Steps:
  1. `#prepareFilesystem` returns `existing` (the file exists and its size is > 0).
  2. `keyProvider.getOrCreateKey({allowCreate: !existing && !readonly})`.
  3. Checks the key length is 32 bytes, or throws `INVALID_VAULT_KEY`.
  4. If the file is new and the connection is writable, runs `#createFile`.
  5. `new Database(path, {readonly, fileMustExist:true, timeout: busyTimeoutMs})`.
  6. Pragmas, in order: `cipher='sqlcipher'`, `legacy=4`, `key="x'<hex>'"`. Then `#verifyKey`, then `temp_store=MEMORY` and `foreign_keys=ON`. When writable, also `journal_mode=DELETE` and `synchronous=FULL`.
  7. On any error the handle is closed. Connector errors are rethrown as they are; anything else becomes `VAULT_ENCRYPTION_INIT_FAILED`.
  8. The key buffer is always zeroed (`key.fill(0)`) in `finally`.
  9. Logs `opening` and `opened` (with `durationMs` and `created`).
- **`diagnostics()`**: lists non-`sqlite_*` tables, `PRAGMA cipher`, `user_version`, and the file and directory modes. Any error becomes `VAULT_DIAGNOSTICS_FAILED`.
- **`close()`**: idempotent. Closes the connection and logs.
- **`#prepareFilesystem(dbPath, readonly): boolean`**:
  - When writable, `mkdirSync(dir, recursive, 0700)` and then `chmodSync(dir, 0700)`. Note this chmod runs on every open.
  - `realpathSync(dir) !== dir` throws `UNSAFE_VAULT_PATH`, so symlinked parent directories are rejected.
  - `lstat`: an existing entry that is not a regular file throws `UNSAFE_VAULT_PATH`.
  - Read-only mode with a missing file throws `VAULT_NOT_FOUND`.
  - Any other filesystem error becomes `UNSAFE_VAULT_PATH`.
- **`#createFile(dbPath)`**: `open(O_CREAT|O_RDWR|O_NOFOLLOW, 0600)`. Checks `fstat.isFile()` (else `UNSAFE_VAULT_PATH`), then runs `fchmod 0600`.
- **`#verifyKey(db)`**: `SELECT count(*) FROM sqlite_master`. A failure throws `VAULT_WRONG_KEY_OR_NOT_ENCRYPTED`.
- **`modeOf(target)`** (module function): returns `"0o<octal>"` of `stat.mode & 0o777`.

The settings mirror Python `SQLCipherEncryption` (SQLCipher 4, raw key, rollback journal) so that `input_guardrails.scripts.check_vault` can read the file.

### 4.8 `db/database.ts`

The process-wide application database (not the vault).

**Types**
- `SqlParams = readonly unknown[] | Readonly<Record<string, unknown>>`: positional `?` or named `@name`.
- `RunResult {changes; lastInsertRowid}`.
- `InitDatabaseOptions {config?; logger?; keyProvider?; migrations?; readonly?}`.
- Internal `State {connector; db; statements: Map<string, SqliteStatement>; cacheSize}`.
- Module state: `state: State|null` and `exitHookInstalled`.

**Functions**
- **`initDatabase(options?): SqliteDatabase`**. Idempotent: if a connection is open, its db is returned and all options are ignored.
  1. Config comes from `options.config ?? getConfig()`, the logger from `options.logger ?? getLogger()`.
  2. Key provider: `OsKeyringKeyProvider(appDb.keyringService, keyringAccountForPath(appDb.path), [legacy])`.
  3. Opens a `SqlCipherConnector` (`name:'app'`).
  4. When not read-only, runs `runMigrations(db, options.migrations ?? APP_MIGRATIONS, logger)`. On error it closes and rethrows.
  5. Sets `state`. On the first init only, installs `process.once('exit', closeDatabase)`.
- **`getDb()`**: returns `state?.db ?? initDatabase()`, so any helper call opens the database lazily.
- **`closeDatabase()`**: clears `state` and closes the connector. A later call reopens.
- **`query<T>(sql, params?) : T[]`**, **`queryOne<T>(sql, params?) : T|undefined`**, **`execute(sql, params?) : RunResult`**: use the cached prepared statement. An array is spread as positional parameters, an object is bound as named parameters. Errors from better-sqlite3 (SQLite errors such as constraint violations) propagate unchanged.
- **`transaction<T>(fn: () => T): T`**: `getDb().transaction(fn).immediate()`. It runs `BEGIN IMMEDIATE`, commits, and rolls back on throw. Nested calls become savepoints. `fn` must be synchronous.
- **`prepared(sql)`** (internal): an LRU over a `Map`. A hit is moved to the most-recent position. On a miss the statement is prepared and inserted, and the oldest entry is evicted when `size > cacheSize` (`APP_DB_STATEMENT_CACHE_SIZE`, default 256).

### 4.9 `db/index.ts`

A barrel. It re-exports the `database.ts` API, `MigrationError`, `runMigrations`, `Migration`, `MigrationErrorCode`, `APP_MIGRATIONS` and `type SqliteDatabase`.

### 4.10 `db/migrations.ts`

- `interface Migration { version: number; name: string /* snake_case */; up(db): void }`.
- `type MigrationErrorCode = 'MIGRATION_LIST_INVALID'|'MIGRATION_NAME_MISMATCH'|'DB_NEWER_THAN_CODE'|'MIGRATION_FAILED'`.
- `class MigrationError extends Error`: `(code, message, {cause}?)`, `name='MigrationError'`.
- **`validate(migrations)`** (internal): versions must be strictly ascending positive integers, and names must match `^[a-z0-9_]{1,100}$`. Otherwise it throws `MIGRATION_LIST_INVALID`.
- **`runMigrations(db, migrations, logger): number[]`**:
  1. Validates the list.
  2. `CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PK, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`.
  3. For every applied row: a version the code does not know throws `DB_NEWER_THAN_CODE`; a different name throws `MIGRATION_NAME_MISMATCH`.
  4. Each pending migration runs in its own `BEGIN IMMEDIATE` transaction, `up(db)` followed by inserting `(version, name, Date.now())`. A failure is logged and throws `MIGRATION_FAILED` (with the cause), and that migration is rolled back. Migrations that already succeeded in this call stay committed.
  5. Returns the versions applied in this call (an empty array when the schema is current).

### 4.11 `db/migrations/index.ts`: `APP_MIGRATIONS`

| v | name | Effect |
|---|---|---|
| 1 | `create_contract_references` | `contract_references(name PK, address, created_at)` |
| 2 | `create_calculator_references` | `calculator_references(name PK, value REAL, created_at)` |
| 3 | `create_orchestrator_runs` | `orchestrator_runs(id PK, user_id, session_id, request_id, status, intent_hash, raw_json✓, final_json✓, result_json✓, created_at)`; indexes `orchestrator_runs_user(user_id, created_at DESC)`, `orchestrator_runs_request(request_id)`. ✓ = `CHECK(json_valid)` |
| 4 | `add_orchestrator_runs_intent_and_report` | Adds nullable `intent_json✓`, `report_json✓` |
| 5 | `create_agent_tables` | `agent_sessions`, `agent_runs` (status running/completed/failed), `agent_messages` (AUTOINCREMENT), `agent_steps` (PK run_id+step_id); indexes `agent_runs_session`, `agent_messages_session`. Owned by agents/openai-sdk |
| 6 | `keep_only_raw_and_final_run_json` | Copies `result_json` into `final_json.$.result`; drops `result_json`, `intent_json`, `report_json` |
| 7 | `create_tool_aborts` | `tool_aborts` + indexes `tool_aborts_tool(tool, aborted_at DESC)`, `tool_aborts_aborted_at(aborted_at DESC)` |
| 8 | `create_execution_tickets` | `execution_tickets` (status CHECK of 7 values, `step_count 1..10`, `executed_steps 0..step_count`, `requests_json✓`, …), index `execution_tickets_user` |
| 9 | `add_execution_ticket_steps` | `execution_tickets.simulated_block`; `execution_ticket_steps(ticket_id FK, step_index 1..10, tx_hash UNIQUE, status submitted/confirmed/reverted/mismatch, …, PK(ticket_id, step_index))` |
| 10 | `add_execution_ticket_simulation` | `execution_tickets.simulation_json✓` |
| 11 | `add_execution_ticket_plan` | `execution_tickets.plan_json✓` |
| 12 | `agent_runs_clarification` | Rebuilds `agent_runs` (statuses + waiting/cancelled/expired; pending_kind/step_id/question, waiting_since, questions_asked, reask_count, clarifications_json✓ default `'[]'`), and rebuilds `agent_messages` and `agent_steps` so their FKs point at the new table (rename-aside technique because FKs are ON) |
| 13 | `read_ticket_json_from_run` | Creates missing run rows for orphan tickets; writes `final_json.$.handoff` (intentHash, chainId, simulatedBlock, account, transactionRequests, plan) and `$.simulation` from ticket columns; drops `requests_json`, `simulation_json`, `plan_json` from tickets |
| 14 | `create_execution_results` | `execution_results(ticket_id PK FK, status final-only, result_json✓, created_at)` + index; backfills final tickets |
| 15 | `add_agent_sessions_user_id` | `agent_sessions.user_id` (nullable) + index `agent_sessions_user` |
| 16 | `create_user_policy_configs` | `user_policy_configs(user_id PK, policy_json✓, updated_at)` |
| 17 | `scope_user_policies_to_wallets` | Rebuild with `PK(user_id, wallet_id)`; existing rows get `wallet_id = lower(user_id)` |
| 18 | `create_across_wallet_policy_limits` | `user_across_wallet_limits(user_id PK, limits_json✓, updated_at)` |
| 19 | `combine_user_and_wallet_policy_rows` | Upserts those rows into `user_policy_configs` with `wallet_id='*'`; drops `user_across_wallet_limits` |
| 20 | `create_phonebook_contacts` | `phonebook_contacts(PK(user_id, name), address, created_at, updated_at)` |
| 21 | `create_users` | `users(user_id PK, username UNIQUE, password_hash, created_at)`, `user_wallets(address PK, user_id FK users, created_at)` + index |
| 22 | `agent_chat_ownership` | `agent_runs.firewall_verdict` (NULL/ALLOW/SUSPICIOUS), `agent_runs.firewall_trace_id` |
| 23 | `create_phonebook_blocked` | `phonebook_blocked(PK(user_id, wallet_id, blocked_address), name default '')` + index `phonebook_blocked_lookup` |
| 24 | `refactor_execution_tables_and_simulation_results` | Renames `orchestrator_runs` to `simulation_results`; creates `trxn_status` and `execution_trxn_reference`; copies `execution_ticket_steps ⨝ execution_tickets` rows into both (`trxn_status.id = ticket_id||':'||step_index`, `to_address = t.account_address`, `value='0'`, `asset_symbol='ETH'`); drops `execution_results`, `execution_ticket_steps`, `execution_tickets` |
| 25 | `scope_calculator_references` | `calculator_references.user_id`, `.session_id` + index `calculator_references_scope`. Older rows keep NULL and become unreadable by the tool |
| 26 | `create_auth_sessions` | Stores authenticated sessions |
| 27 | `calculator_references_unique_per_chat` | Scopes calculator placeholder names to user and chat |
| 28 | `execution_ticket_snapshots` | Stores the wallet handoff snapshot for a prepared execution |
| 29 | `name_policy_wallet_address` | Renames `user_policy_configs.wallet_id` to `wallet_address`, preserving existing rows |

Databases that recorded `name_policy_wallet_address` as version 28 in an earlier
local build are reconciled at startup after checking their schema. The reconciliation
creates the missing ticket snapshot table and records the canonical 28/29 names in
one transaction.

The resulting schema is in §5.1.

### 4.12 `repositories/across-wallet-policy.repository.ts`

- `ALL_WALLETS_KEY = '*'`.
- `interface AcrossWalletPolicyStore { get(userId); update(userId, change) }`.
- **`get(userId): AcrossWalletLimits|null`** (internal, also exposed): `SELECT policy_json FROM user_policy_configs WHERE user_id=? AND wallet_address='*'`, then `parseAcrossWalletLimits(JSON.parse(...), '<stored across-wallet limits>')`. It throws whatever the parser throws for invalid stored JSON.
- **`acrossWalletPolicyStore.update(userId, change)`**: inside `transaction()` it reads the current value, calls `change(current)` (which validates and may throw, causing a rollback), upserts the JSON with `updated_at=Date.now()`, and returns the new limits.

### 4.13 `repositories/chat-history.repository.ts`

- Types:
  - `DeleteChatSessionInput {sessionId; userId; includeTransactions}`
  - `DeletedCounts {messages; runs; steps; transactions: {tickets; ticketSteps; results; orchestratorRuns}|null}`
  - `DeleteChatSessionResult = {kind:'deleted'; deleted} | {kind:'not_found'}`
  - `ChatHistoryRepository`
- `USER_TICKETS` constant (SQL string). **Declared but unused.**
- **`chatHistoryRepository.deleteSession({sessionId, userId, includeTransactions})`**, all inside one `transaction()`:
  1. Ownership check `SELECT id FROM agent_sessions WHERE id=? AND user_id=?`. If no row, returns `not_found`. A chat that exists but has no owner (pre-v15) looks the same as a missing one.
  2. Deletes `agent_steps` (via the runs of the session), then `agent_messages`, then `agent_runs`, then the `agent_sessions` row.
  3. If `includeTransactions`:
     - selects `trxn_id` from `execution_trxn_reference` (matched on session and user);
     - deletes those reference rows, counted as `tickets`;
     - deletes `trxn_status` rows by id through `json_each`, counted as `ticketSteps`;
     - deletes `simulation_results` (matched on session and user), counted as `orchestratorRuns`.

     `results` is always 0.
  4. Returns the counts.

### 4.14 `repositories/execution-tickets/execution-tickets.repository.ts`

Execution tickets **after migration 24**:
- A ticket is the set of `execution_trxn_reference` rows sharing an `execution_id`, one row per step. Its status and counters are duplicated on every row.
- Each row joins `trxn_status` (one per step) and `simulation_results`. The ticket's chain, account, simulated block, transaction requests, simulation and plan are read from `simulation_results.final_json` (`$.handoff.*`, `$.simulation`).

**`class ExecutionTicketError extends Error`**: `code: 'not_awaiting_signature'|'run_not_saved'|'invalid_transition'`, plus a message.

**Internal**
- `Row`: the ticket row shape.
- `SELECT_TICKET`: the join SQL described above.
- `read(id)`: `SELECT_TICKET WHERE ref.execution_id=? LIMIT 1`, mapped through `toTicket`.
- `toTicket(row)`:
  - Throws `Error('unknown ticket status in database')` for an invalid status.
  - Throws `Error('ticket run has no transaction requests in final_json')` if `requests_json` is null.
  - Parses `simulation`, `plan` and `transactionRequests` through `fromJsonString`.
- `StepRow`, `STEP_STATUSES = ['submitted','confirmed','reverted','mismatch']`.
- `toStep(row)`: throws `Error('unknown step status in database')` for any other status.

**Exported functions**

| Function | Behaviour |
|---|---|
| `createExecutionTicket({run, context, ttlMs, now?}): ExecutionTicket` | Preconditions: `run.result.status==='awaiting_signature'` and `run.hostOnly.handoff` set (else `not_awaiting_signature`); `ttlMs` a positive safe integer (else `RangeError`); a `simulation_results` row with `id = run.hostOnly.runId` must exist (else `run_not_saved`). Then, in one transaction, for each `handoff.transactionRequests[i]` it inserts a `trxn_status` row (`id = "<runId>:<i+1>"`, `status='prepared'`, `to/value/data` from the request, `gas_fee = sim.gasCost`, `gas_used = Number(sim.gasUsed)`, `amount_change = sim.nativeChange ?? (value!=='0' ? '-'+value : null)`, `balance_changes_json = tokenChanges` if non-empty, `asset_symbol='ETH'`) and an `execution_trxn_reference` row (`execution_status='awaiting_approval'`, `step_count = N`, `expires_at = now+ttlMs`). Returns `read(runId)`; throws `Error('ticket was not stored')` if the read finds nothing. A duplicate call fails on the `trxn_status` PK. |
| `getExecutionTicket(id, now=Date.now())` | Reads the ticket. If it is expired (only `awaiting_approval` past `expiresAt` counts, per `domain/execution-ticket.isExpired`), it calls `transitionExecutionTicket(..., to:'expired', reasonCode:'ticket_expired')` and returns the result or a fresh read. `undefined` if the ticket is missing. |
| `transitionExecutionTicket(id, {from,to,executedSteps?,reasonCode?,now?})` | `canTransition(from,to)`, else throws `invalid_transition`. In a transaction: reads the current ticket and returns `undefined` if it is missing or its status ≠ `from` (compare-and-set). Throws `invalid_transition` if the ticket is expired and `to` is not `expired`/`rejected`, or if `executedSteps` decreases or exceeds `stepCount`. `reasonCode` goes through `safeReasonCode`. `UPDATE execution_trxn_reference … WHERE execution_id=? AND execution_status=@from` updates every step row; with 0 changes it returns `undefined`, otherwise the re-read ticket. |
| `getExecutionResult(ticketId): ExecutionResultRecord|undefined` | Computed on read, with no stored row. `undefined` unless the ticket is in a terminal status. Builds `ExecutionResult` from the ticket plus `listTicketSteps`. `createdAt` and `finishedAt` are the ticket's `updatedAt`. |
| `listExecutionResults({status?, limit?})` | Limit defaults to 50 and is capped at 500. Selects distinct terminal `execution_id`s, optionally of one status, ordered by `created_at DESC`, and maps each through `getExecutionResult`. |
| `listTicketSteps(ticketId)` | Steps with a non-null `tx_hash`, ordered by `step_index`. |
| `listPendingTicketSteps()` | Every `trxn_status.status='submitted'` step across all tickets, ordered by `created_at` then `execution_id`. |
| `claimTicketStep({ticketId, stepIndex, txHash, now?}): 'claimed'|'same'|'step_taken'|'hash_used'` | `txHash` is lowercased. In a transaction: a missing step returns `step_taken`. A step that already has a hash returns `same` if the hash is equal and the status is `submitted`, otherwise `step_taken`. A hash used by any `trxn_status` row returns `hash_used`. Otherwise it sets `status='submitted'` and `tx_hash` and returns `claimed`. |
| `settleTicketStep({ticketId, stepIndex, status, txHash, blockNumber, nonce, reasonCode?, now?})` | `UPDATE trxn_status SET status, tx_hash(lower), block_number, nonce, reason_code(safe) … WHERE … AND status='submitted'`. If changes ≠ 1, throws `invalid_transition` ("step is not waiting for verification"). |
| `releaseTicketStep(ticketId, stepIndex)` | Resets a `submitted` step to `prepared` and clears hash, block and nonce. Silent if nothing matched. |
| `getTrxnStatus(id)` | One `trxn_status` row as `TrxnStatusRecord` (camelCase). |
| `listTrxnForExecution(executionId)` | All `trxn_status` rows of one execution, ordered by step. |
| `executionTicketStore: ExecutionTicketStore` | Adapter object: `get`, `transition`, `listSteps`, `listPendingSteps`, `claimStep`, `settleStep`, `releaseStep` delegate to the functions above. |

Types: `CreateExecutionTicketInput`, `TicketTransition`, `ExecutionResultStatus` (`succeeded|failed|rejected|expired`), `ExecutionResultStep`, `ExecutionResult`, `ExecutionResultRecord`, `ClaimStepResult`, `TrxnStatusRecord`.

### 4.15 `repositories/execution-tickets/index.ts`

A barrel for all the exported functions, `ExecutionTicketError`, `executionTicketStore` and the exported types. The internal `Row`/`StepRow` types and `read`/`toTicket`/`toStep` are not exported.

### 4.16 `repositories/orchestrator-runs/orchestrator-runs.repository.ts`

**Types**
- `OrchestratorRunRecord {id; userId; sessionId; requestId; status; intentHash|null; raw; final: StoredHostRecord; result; intent: ExecutionIntent|null; report: SimulationReport|null; createdAt}`
- `StoredHostRecord = Omit<HostOnlyRecord,'error'> & {result; error?: {name; code?; stage?}}`
- `SaveOrchestratorRunInput {run; raw; context; now?}`
- `COLUMNS` (constant): the 9 `simulation_results` columns.

**Functions**
- **`saveOrchestratorRun(input): string`**:
  - Inserts into `simulation_results`: `id = run.hostOnly.runId`, `user_id`/`session_id` from the context, `request_id`/`status` from `run.result`, `intent_hash = hostOnly.fullIntentHash ?? null`, `raw_json = toJsonString(raw)`, `final_json = toJsonString({...hostOnly, result})`, `created_at = now`.
  - Write-once: a duplicate id throws a SQLite PK error. `RunJsonError` is thrown for values that cannot be serialized or are too long.
  - Alias: `saveSimulationResult`.
- **`getOrchestratorRun(id)`**: one row through `toRecord`. Alias: `getSimulationResult`.
- **`listOrchestratorRunsForUser(userId, limit=50)`**: limit capped at 500 (an invalid value becomes 50), ordered by `created_at DESC, id`. Alias: `listSimulationResultsForUser`.
- **`toRecord(row)`** (internal): parses `final_json`. `result = final.result`, `intent = final.resolvedIntent ?? null`, `report = final.steps.findLast(s => s.report)?.report ?? null`.

### 4.17 `repositories/orchestrator-runs/run-json.ts`

- `MAX_RUN_JSON_LENGTH = 1_000_000` characters.
- `class RunJsonError extends Error`.
- **`toJsonString(value): string`**: `JSON.stringify(value ?? null, replacer)`.
  - The replacer turns a bigint into a decimal string, and an `Error` into `{name, code?, stage?}` (string `code`/`stage` only; message and cause are dropped).
  - Undefined fields are dropped.
  - Throws `RunJsonError` if stringify throws (for example on a cycle), returns undefined, or produces text longer than the limit.
- **`fromJsonString<T>(text): T`**: throws `RunJsonError` if `text` is not a string or the JSON is invalid.
- `errorSummary(error)` (internal).

### 4.18 `repositories/orchestrator-runs/index.ts`

A barrel: the six run functions, their types, `MAX_RUN_JSON_LENGTH`, `RunJsonError`, `fromJsonString` and `toJsonString`.

### 4.19 `repositories/policy-usage.repository.ts`

- `SpendingKey {userId; walletId; chainId; asset; date: 'YYYY-MM-DD' UTC}`.
- `interface TransactionHistoryReader { sumSince({userId, walletId, chainId, asset, fromNs, toNs}): bigint; sumAcrossWalletsSince({userId, chainId, asset, fromNs, toNs}): bigint }`. Interface only; the implementations live in the policy module or tests.
- `interface PolicyUsageRepository { getCommitted(key): bigint; addCommitted(key, amount): void }`.
- **`class InMemoryPolicyUsageRepository`**:
  - A private `Map<string,bigint>`.
  - `getCommitted` returns the stored value or `0n`.
  - `addCommitted` throws `Error('committed spending cannot be negative')` if `amount<0n`, then accumulates.
  - `serialize(key)` builds `JSON.stringify([userId, lower(walletId), chainId, lower(asset), date])`.
- No DB access, despite the file's location.

### 4.20 `repositories/tool-aborts.repository.ts`

- `MAX_ABORT_REASON_LENGTH = 200`.
- Types: `RecordToolAbortInput {tool; requestId?: string|number|null; reason?: unknown; durationMs; now?}` and `ToolAbortRecord {id; tool; requestId; reason; durationMs; abortedAt}`.
- **`recordToolAbort(input): number`**:
  - `INSERT INTO tool_aborts`.
  - `requestId` is stored as `String(...)` or null.
  - `reason` goes through the internal `safeReason`: only strings are kept, whitespace is collapsed and trimmed, empty becomes null, and the text is cut to 200 characters.
  - `durationMs` becomes `max(0, round(finite ? v : 0))`.
  - `aborted_at` is `now ?? Date.now()`.
  - Returns `lastInsertRowid` as a number. Throws on a DB error.
- **`listToolAborts({tool?, limit?}): ToolAbortRecord[]`**: limit defaults to 50 and is capped at 500. Ordered by `aborted_at DESC, id DESC`, optionally filtered by tool.
- `toRecord(row)` (internal).

### 4.21 `repositories/transaction-history.repository.ts`

- Types:
  - `ListTransactionsInput {userId; sessionId?; timestamp?; limit}`
  - `TransactionStep {stepIndex; txHash; status (4 values); blockNumber; nonce; reasonCode; createdAt; updatedAt}`
  - `TransactionRecord {ticketId; sessionId; requestId; status (7 values); chainId; account; intentHash; stepCount; executedSteps; reasonCode; createdAt; updatedAt; expiresAt; steps}`
  - `TransactionHistoryRepository`
- `LIST_TICKETS` (SQL): a subquery over `execution_trxn_reference GROUP BY execution_id` (bare columns: one arbitrary row per execution) joined to `simulation_results`. Chain and account come from `final_json.$.handoff`. Filters are `user_id = @userId`, optional `@sessionId` and optional exact `@timestamp` (on `created_at`), each written as `@x IS NULL OR …`. Ordered by `created_at DESC, execution_id DESC`, `LIMIT @limit`.
- `LIST_STEPS` (SQL): reference ⨝ `trxn_status` for the ids passed as a JSON array through `json_each`, with `tx_hash IS NOT NULL`, ordered by execution then step.
- **`transactionHistoryRepository.listForUser(input)`**: both reads run in one `transaction()` (a consistent snapshot). Steps are grouped per ticket. `limit` is not range-checked here; the controller checks 1..200.

### 4.22 `repositories/user-policy.repository.ts`

- `interface UserPolicyStore { get(userId, walletAddress); update(userId, walletAddress, change) }`.
- **`get`**: `SELECT policy_json FROM user_policy_configs WHERE user_id=? AND wallet_address=lower(walletAddress)`, then `parseUserConfigurables(JSON.parse(...), '<stored policy>')`, or null.
- **`userPolicyStore.update`**: in a transaction, reads, calls `change(current)` and upserts `(userId, lower(walletAddress), JSON, now)`. Returns the policy.

### 4.23 `repositories/vault/vault.constants.ts`

The on-disk contract shared with Python (`input_guardrails.core.enums`, `adapters/storage/sqlite_vault.py`).

- `VAULT_SCHEMA_VERSION = 5`.
- `SOURCES = ['USER','EXTERNAL']`, type `Source`.
- `CATEGORIES = ['ethereum_name','contact_name','phone_number','email_id','public_address','transaction_hash','number']`, type `Category`.
- `PLACEHOLDER_PREFIX`: `Placeholder_Eth_name`, `Placeholder_Contact_name`, `Placeholder_Phone_number`, `Placeholder_Email_id`, `Placeholder_Public_address`, `Placeholder_Transaction_hash`, `Placeholder_Number`.
- Tables: `WEB3_TABLE='web3_placeholders'`, `PERSONAL_TABLE='personal_placeholders'`, `COUNTER_TABLE='session_placeholder_counters'`, `RESOLUTION_TABLE='tool_resolutions'`.
- `MAPPING_TABLES` (the first two) and `VAULT_TABLES` (all four), with types `MappingTable` and `VaultTable`.
- `WEB3_CATEGORIES = [ethereum_name, public_address, transaction_hash]`, `PERSONAL_CATEGORIES = [number, phone_number, contact_name, email_id]`.
- **`tableFor(category): MappingTable`**: web3 or personal.

### 4.24 `repositories/vault/vault.errors.ts`

- `VaultErrorCode`: `VAULT_SCHEMA_UNSUPPORTED | VAULT_INDEX_INVALID | DUPLICATE_MAPPING_IDENTITY | MAPPING_SCOPE_MISMATCH | INVALID_MAPPING_IDENTITY | PLACEHOLDER_FORMAT_INVALID | PLACEHOLDER_COUNTER_INVALID | PLACEHOLDER_STORAGE_FAILED | RESOLUTION_STORAGE_FAILED | VAULT_QUERY_FAILED | VAULT_QUERY_NOT_READONLY`.
- `class VaultError extends Error {code}`: the message is the code. The codes match the Python vault so the worker can surface them as reason codes.

### 4.25 `repositories/vault/vault.types.ts`

| Type | Fields |
|---|---|
| `MappingIdentity` | `userId, sessionId, promptId, source, category, normalizedValue` |
| `ResolvedMapping` | `placeholderName, placeholderValue, createdAt` (unix seconds REAL), `reused` |
| `MappingRow` | `table, id, user_id, session_id, prompt_id, source, placeholder_name, placeholder_value, tag, created_at` |
| `ResolutionRow` | `id, user_id, session_id, source, source_placeholder, resolved_placeholder, resolved_value, tag, resolver, created_at` |
| `MappingFilter` | `table?, userId?, sessionId?, promptId?, limit` |
| `ResolutionFilter` | `userId?, sessionId?, limit` |
| `NewResolution` | `sourcePlaceholder, tag, resolvedValue, resolver` |
| `ResolutionScope` | `userId, sessionId, source` |

### 4.26 `repositories/vault/vault.schema.ts`

- Column lists: `MAPPING_COLUMNS`, `COUNTER_COLUMNS`, `RESOLUTION_COLUMNS`.
- `allowed(categories)`: sorted, single-quoted, comma-joined list for a CHECK clause (same as Python `_allowed`).
- `mappingTableDdl(table, categories)`, `counterTableDdl()`, `resolutionTableDdl()`: DDL text (§5.2).
- `listTables(db)`: a set of non-`sqlite_*` table names. `sameSet(a,b)`: set equality.
- `uniqueIndexes(db, table)`: the column lists of unique indexes, from `PRAGMA index_list` and `index_info` (index names are quoted).
- `hasIndex(indexes, expected)`: an exact ordered match.
- **`validate(db)`**:
  - Each mapping table must have exactly `MAPPING_COLUMNS`, else `VAULT_SCHEMA_UNSUPPORTED`. It must have unique indexes `(user_id,session_id,source,tag,placeholder_name)` and `(user_id,session_id,prompt_id,source,tag,placeholder_value)`, else `VAULT_INDEX_INVALID`.
  - The counter table must have exactly its columns and a unique index `(user_id,session_id,source,tag)`.
  - The resolution table must have exactly its columns and unique indexes `(user_id,session_id,source,source_placeholder)` and `(…,resolved_placeholder)`.
- **`ensureVaultSchema(db, logger, {readonly})`**:
  - Runs inside `BEGIN IMMEDIATE` when writable, or without a transaction when read-only.
  - An empty DB opened writable gets all four tables created, `user_version=5` set, and is validated.
  - Otherwise the table set must equal `VAULT_TABLES` and `user_version` must be 5, or it throws `VAULT_SCHEMA_UNSUPPORTED` (logged). Then it validates.
  - It never migrates.

### 4.27 `repositories/vault/vault.repository.ts`

**`class VaultRepository`**
- `constructor(db, logger)`. If `!db.readonly`, it prepares per-mapping-table `findByValue` and `insert` statements plus the counter get, insert and update statements. Read-only instances have none of them.

**Allocation**
- **`resolveMappings(identities): ResolvedMapping[]`**:
  - An empty input returns `[]`.
  - Runs `#validateIdentities` and stamps `now = Date.now()/1000`.
  - Runs `#resolveOne` per identity inside one IMMEDIATE transaction and returns results in input order.
  - A `VaultError` is rethrown after logging `{code}`. Any other error is logged and becomes `PLACEHOLDER_STORAGE_FAILED` (rolled back).
  - Logs a summary: `promptId`, `total`, `allocated`, `reused`, `byCategory`, `durationMs`. No values are logged.
- **`#resolveOne(identity, now)`**:
  - Missing statements (read-only DB) throw `PLACEHOLDER_STORAGE_FAILED`.
  - If the same `(user, session, prompt, source, tag, value)` exists, it is returned with `reused:true`.
  - Otherwise the counter is read. With no row, `index=1` and a counter row is inserted with `next_index=2`. With a row, `index=next_index` (an index below 1 throws `PLACEHOLDER_COUNTER_INVALID`) and `next_index` is set to `index+1`.
  - Inserts the mapping `<${PREFIX}${index}>` and returns `reused:false`.
  - Reuse is scoped per prompt. A new prompt in the same session gets a new index for the same value.
- **`#validateIdentities(ids)`**:
  - Each id needs non-blank string `userId`, `sessionId` and `promptId`, a string `normalizedValue`, a valid source and a valid category, else `INVALID_MAPPING_IDENTITY`.
  - A duplicate full identity throws `DUPLICATE_MAPPING_IDENTITY`.
  - More than one `(user, session, prompt, source)` scope in a call throws `MAPPING_SCOPE_MISMATCH`.

**Queries**
- **`listMappings({table?, userId?, sessionId?, promptId?, limit})`**: per table, `WHERE` from the given filters, `ORDER BY created_at, id LIMIT ?`. Results are merged, re-sorted and sliced to `limit`. Each row is tagged with its `table`.
- **`listResolutions({userId?, sessionId?, limit})`**: `tool_resolutions` ordered by `created_at, id`.
- **`findResolutions(scope, names)`**: names are deduplicated (empty returns `[]`, more than 512 throws `VAULT_QUERY_FAILED`). Exact `user/session/source` match with `resolved_placeholder IN (…)`, ordered by id. Satisfies `ResolutionLookup`.
- **`findMappingsByName(scope, names)`**: the same limits, over both mapping tables by `placeholder_name`.
- **`recordResolutions(scope, entries): ResolutionRow[]`**:
  - An empty input returns `[]`; more than 512 entries throws `RESOLUTION_STORAGE_FAILED`.
  - In one IMMEDIATE transaction it computes `max N` from `substr(resolved_placeholder, 10, len-10)`, which parses `<ResolvedN>`, scoped to user, session and source.
  - For each entry, an existing `(scope, source_placeholder)` row is returned as is (idempotent). Otherwise it inserts `<Resolved${next++}>` with `created_at = Date.now()/1000` and returns the re-selected row.
  - Any error is logged and becomes `RESOLUTION_STORAGE_FAILED`.
- **`countRows(): Record<VaultTable, number>`**.
- **`queryReadOnly(sql, params=[])`**: prepare (failure → `VAULT_QUERY_FAILED`). The statement must be `readonly && reader`, else `VAULT_QUERY_NOT_READONLY`. Then `all` (failure → `VAULT_QUERY_FAILED`).
- `#query(sql, params)`: prepare and `all`. Errors become `VAULT_QUERY_FAILED`.
- **`whereClause(filters)`** (module function): builds `col=?` conjunctions for defined values. Column names come only from code.

Table names are only ever interpolated from constants. Every value is a bound parameter.

### 4.28 `repositories/vault/index.ts`

Re-exports the constants, `VaultError`/`VaultErrorCode`, `ensureVaultSchema`, `VaultRepository` and all types.

### 4.29 `users/database.ts`

**`class DbUserStore implements UserStore`** (interface in `core/src/auth.ts`)

| Method | SQL / behaviour |
|---|---|
| `create(user): boolean` | `INSERT OR IGNORE INTO users (user_id, username, password_hash, created_at)`. Returns `changes===1`, so false for a duplicate username or id |
| `findByUsername(username)` | `SELECT … WHERE username=?` → `UserRecord{userId, username, passwordHash}` |
| `findById(userId)` | `SELECT … WHERE user_id=?` |
| `listWallets(userId): Address[]` | `SELECT address FROM user_wallets WHERE user_id=? ORDER BY created_at, address` |
| `linkWallet(userId, address): boolean` | `INSERT OR IGNORE INTO user_wallets`, then re-reads the owner. Returns true only when the wallet belongs to this user. `address` is the PK, so a wallet never joins a second account |

The caller supplies the address case. `auth.ts` passes lowercase addresses.

### 4.30 `phonebook/database.ts`

Types: `PhonebookContact {name; address; createdAt; updatedAt}`, `ContactInput {name; address}`, `BlockedContactEntry {userId; walletId; blockedAddress; name}`, `BlockContactInput {blockedAddress; name?}`.

| Function | Behaviour |
|---|---|
| `listContacts(userId)` | All contacts ordered by name |
| `getContact(userId, name)` | One contact or `undefined`. Name match is exact (case-sensitive, BINARY) |
| `addContact(userId, input, now?) : boolean` | `INSERT … ON CONFLICT(user_id,name) DO NOTHING`. False if the name exists |
| `updateContact(userId, input, now?) : boolean` | Updates address and `updated_at`. False if missing |
| `deleteContact(userId, name) : boolean` | False if missing |
| `listBlockedContacts(userId, walletId)` | Rows where `wallet_id IN (lower(walletId), '*')`, ordered by name then address |
| `blockContact(userId, walletId, input) : BlockedContactEntry` | Lowercases address and wallet, trims the name (default `''`), upserts and updates the name on conflict. Returns the normalized entry |
| `unblockContact(userId, walletId, address) : boolean` | Deletes an exact `(user, lower wallet, lower address)` row. A `'*'` block is removed only when `walletId='*'` is passed |
| `isContactBlocked(userId, walletId, address) : boolean` | `count(*)` over `wallet_id IN (wallet, '*')` |

Contact addresses are stored exactly as given; validation happens in the HTTP service. Blocked addresses are lowercased.

### 4.31 `phonebook/index.ts`

`export * from './database.js'`, plus `PhonebookService` and `phonebookRoutes` from the HTTP layer. Not imported anywhere.

### 4.32 `reference-resolver.ts`

**Types**
- `Address = \`0x${string}\``.
- `ReferenceResolverErrorCode` (14 codes, §7) and `class ReferenceResolverError {code}`.
- `TokenConfig`: `chainId → UPPERCASE symbol → {address, decimals}`. Trusted config.
- `ResolutionLookup { findResolutions(scope, names): rows | Promise<rows> }`.
- `ExecutionStep`: `{kind:'native_transfer'; to; value; data:'0x'}` | `{kind:'erc20_transfer'; to: token; value:'0'; data}`.
- `ExecutionIntent {version:'1'; requestId; chainId; account; steps}`. Mirrors `execution-intent.schema.json` v1.
- `ResolutionContext`: inferred from `contextSchema`.

**Schemas**
- `reference`: `/^<Resolved[1-9]\d{0,8}>$/`.
- `requestSchema` (strict): `chainId` int 1..MAX_SAFE, and `steps` (1..10) as a discriminated union:
  - `native_transfer{to, amount}`
  - `erc20_transfer{token /^[A-Za-z0-9.$_+-]{1,11}$/, to, amount}`

  All `to` and `amount` values must be `<ResolvedN>`.
- `contextSchema` (strict): `userId`/`sessionId` trimmed 1..1024, `chainId`, `source ∈ SOURCES`, `account{type ∈ eoa|simple|kernel, address /^0x[0-9a-fA-F]{40}$/ → lowercased}`.
- Category sets: `RECIPIENT_CATEGORIES = {ethereum_name, contact_name, public_address}`, `AMOUNT_CATEGORIES = {number}`. `MAX_UINT256 = 2^256-1`.

**`class ReferenceResolver(lookup, tokens)`**
- **`async resolve(request, context): Promise<ExecutionIntent>`**:
  1. Parses the context (`INVALID_CONTEXT`) and the request (`INVALID_REQUEST`).
  2. Request `chainId` ≠ context `chainId` throws `CHAIN_MISMATCH`.
  3. Collects the unique names and calls `lookup.findResolutions({userId, sessionId, source}, names)`. A throw becomes `REFERENCE_LOOKUP_FAILED`.
  4. Two rows with the same `resolved_placeholder` throw `REFERENCE_AMBIGUOUS`.
  5. Builds each step with `#buildStep`.
  6. `requestId = requestIdFor(...)`.
- **`#buildStep(chainId, step, resolved)`**:
  - Recipient: `pick(to, RECIPIENT_CATEGORIES)`, then `toRecipient`.
  - Amount: `pick(amount, AMOUNT_CATEGORIES)`.
  - Native: `value = toBaseUnits(amount, 18)`.
  - ERC-20: token from `tokens[chainId][UPPER(token)]` (else `TOKEN_NOT_SUPPORTED`). `data = 0xa9059cbb ‖ pad64(recipient) ‖ pad64(hex(amount×10^decimals))`, `to = lower(token.address)`, `value='0'`.

**Functions**
- **`toBaseUnits(amount: string, decimals): bigint`** (exported):
  - Only `/^(0|[1-9]\d*)(\.\d+)?$/` is accepted, else `AMOUNT_INVALID`.
  - Trailing fractional zeros are stripped. More fractional digits than `decimals` throws `AMOUNT_PRECISION_EXCEEDED`.
  - Zero throws `AMOUNT_NOT_POSITIVE`; a value above uint256 throws `AMOUNT_OUT_OF_RANGE`.
- **`requestIdFor(ctx, chainId, steps)`**: SHA-256 of `JSON.stringify([userId, sessionId, source, account, chainId, steps])`, formatted as a UUIDv8 (version nibble `8`, variant `8–b`). Deterministic per session and transaction.
- `parse(schema, value, code)`: `safeParse`, throwing a `ReferenceResolverError(code, {cause: zodError})`.
- `pick(resolved, name, allowed)`: a missing name throws `REFERENCE_NOT_FOUND`; a tag not in `allowed` throws `REFERENCE_CATEGORY_MISMATCH`.
- `toRecipient(value)`: a non-address throws `RESOLVED_VALUE_INVALID`; the zero address throws `RECIPIENT_ZERO_ADDRESS`. Returns the lowercased address.

### 4.33 Config, sample, and build files

- **`.env.example`**: sample values for every `EnvSchema` variable. It also lists `INPUT_GUARDRAILS_MODEL_PATH`, `_INJECTION_THRESHOLD`, `_DEVICE`, `_NLP_MODEL` and `_LOG_PATH` (passthrough), `ETHERSCAN_API_KEY`, `ABI_FETCH`, `FIAT_FETCH`, `RPC_URL_1` and `RPC_URL_11155111`. It pins `FIREWALL_MODEL_REVISION=fc071c57…7007` and sets `LOG_PRETTY=true`. It notes that encryption keys never belong in the file.
- **`config/user-configurables.example.json`**: static policy `version "1"`.
  - `supportedOperations`: native and erc20 transfers.
  - `allowedChains`: `[11155111]`.
  - Maximum transaction amount 0.1 ETH, maximum prompt amount 0.2 ETH, maximum gas 0.02 ETH (in wei).
  - Empty daily and monthly limits; autopay disabled.
  - Loaded by the policy module via `MCP_POLICY_FILE` (default `config/user-configurables.json`).
- **`config/phone-book.example.json`**: `{version:"1", blocked:[{address, reason}]}`. Loaded via `MCP_PHONE_BOOK_FILE` (default `config/phone-book.json`). This static phone book is separate from the DB `phonebook_*` tables.
- **`tsconfig.json`**: ES2023, NodeNext, strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noEmit`. Includes `src`, `scripts`, `test`; excludes `src/tools/read_chain_tool/**` and `src/tools/resolve_tool/**`.
- **`tsconfig.build.json`**: extends the base with emit to `dist/` (rootDir `src`), sourcemaps and declarations, and includes only `src`.
- **`package.json`**: `@wallet-agent/core`, ESM, `node >=22.9`. Scripts:

| Script | Command (all `node --env-file-if-exists=.env --import tsx` unless noted) |
|---|---|
| `build` | `tsc -p tsconfig.build.json` |
| `typecheck` | `tsc -p tsconfig.json --noEmit` |
| `test` | `--test 'test/**/*.test.ts'` |
| `firewall:run` | `scripts/run-firewall.ts` |
| `db:query` | `scripts/query-vault.ts` |
| `sim` | `scripts/simulate.ts` |
| `orchestrate` | `scripts/orchestrate.ts` |
| `test:sim-e2e` | `RUN_SIMULATOR_E2E=1 … --test test/integration/simulator/*.test.ts` |
| `test:execution-e2e` | `RUN_EXECUTION_E2E=1 … --test test/integration/execution/*.test.ts` |
| `db:seed` | `scripts/seed-dev-data.ts` |
| `vault:seed-test` | `scripts/seed-test-placeholders.ts` |
| `http` | `src/http/server.ts` |
| `chat:client` | `scripts/chat-client.ts` |
| `propose` | `scripts/propose.ts`. **That file does not exist in `core/scripts/`** |
| `policy` | `scripts/policy.ts` |
| `mcp:check` | `scripts/check-mcp.ts` |
| `test:blocked-manual` | `scripts/test-blocked-contacts.ts` |
| `auth:token` | `node --import tsx scripts/get-session-token.ts` (no env file) |
| `aborts:list` | `scripts/list-aborts.ts` |

Dependencies relevant to this module: `better-sqlite3-multiple-ciphers ^13.1.1`, `@napi-rs/keyring ^2.1.2`, `pino ^10.4.0`, `zod ^4.6.7`, `pino-pretty` (dev).

### 4.34 Scripts

**`scripts/query-vault.ts`** (`npm run db:query`)
- Flags: `--app`, `-u/--user`, `-s/--session`, `--prompt`, `-t/--table`, `--resolutions`, `--sql`, `--limit` (default 200), `--json`.
- `print(label, rows)` writes JSON or `console.table` to stdout. `isMappingTable` is a type guard.
- `main()`: loads config and creates a stderr logger (`vault-cli`). An invalid limit or table returns exit code 2.
  - `--app`: requires `--sql`. Opens the app DB read-only (no migrations), runs `query(sql)`, then closes and flushes.
  - Otherwise opens the vault read-only. `--sql` runs `vault.queryReadOnly`. Without it, prints diagnostics plus row counts, then either `tool_resolutions` (`--resolutions`) or mappings with ISO `created_at`.
  - Errors are logged and return exit code 1.
- The `--app` flag is not in the header usage comment.

**`scripts/seed-dev-data.ts`** (`npm run db:seed`)
- Upserts 6 `contract_references` (real mainnet addresses plus a deliberately invalid `broken_contract`) and 8 `calculator_references` (`a`, `b`, `c`, `zero`, `negative`, `eth_price_usd`, `wallet_balance_eth`, `Mixed_Case`) in one transaction.
- `--reset` deletes only those names.
- Prints both tables, then closes in `finally`.
- Opens the DB writable (applying migrations). The calculator rows are inserted without `user_id`/`session_id`, so after migration v25 they are not readable by the scoped calculator tool (per the v25 comment).

**`scripts/seed-test-placeholders.ts`** (`npm run vault:seed-test`)
- Requires `--user` and `--session`. `--values` defaults to `"10;5"` and is `;`-separated. `--source` is `USER` (default) or `EXTERNAL`.
- Each value is validated with `parseVaultNumber` (from the calculator tool).
- Opens the vault writable via `createVaultContainer(getConfig(), getLogger())`, which can create the file and keyring key. Calls `resolveMappings` with deduplicated values, `promptId:'dev-seed'` and category `number`.
- Prints the placeholder table and exits with code 1 on bad arguments.

**`scripts/list-aborts.ts`** (`npm run aborts:list`)
- Flags: `-t/--tool`, `--limit` (1..500, default 50), `--json`.
- Opens the app DB read-only. If the `tool_aborts` table is missing (migrations have not run), it warns and prints 0. Otherwise it runs `listToolAborts` and prints JSON or a table with ISO timestamps.

---

## 5. Protocols & data formats

### 5.1 App DB (`core/data/app.db`, SQLCipher): final schema after v25

`schema_migrations(version INTEGER PK, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`.

All timestamps are unix **milliseconds** unless noted. ✓ marks a `CHECK(json_valid(...))` column.

| Table | Columns (type, constraints) | Keys / indexes | Writers → readers |
|---|---|---|---|
| `contract_references` | `name TEXT PK`, `address TEXT NN`, `created_at INT NN` | PK | `seed-dev-data` → `tools/contract_reference.ts` |
| `calculator_references` | `name TEXT PK`, `value REAL NN`, `created_at INT NN`, `user_id TEXT`, `session_id TEXT` | PK(name); `calculator_references_scope(user_id, session_id)` | `mcp_tools/reference_calculator.ts`, `seed-dev-data` |
| `simulation_results` (was `orchestrator_runs`) | `id TEXT PK` (runId), `user_id NN`, `session_id NN`, `request_id NN`, `status NN`, `intent_hash`, `raw_json NN ✓`, `final_json NN ✓`, `created_at INT NN` | `orchestrator_runs_user(user_id, created_at DESC)`, `orchestrator_runs_request(request_id)` (index names kept from before the rename) | orchestrator-runs repo → execution-tickets, transaction-history, MCP `simulation_result` |
| `agent_sessions` | `id TEXT PK`, `created_at INT NN`, `updated_at INT NN`, `user_id TEXT` | `agent_sessions_user(user_id)` | agents/openai-sdk core-db-store, `chat/chat-sessions.ts` → chat-history |
| `agent_runs` | `id PK`, `session_id NN FK agent_sessions`, `user_message NN`, `status NN CHECK(running/waiting/completed/failed/cancelled/expired)`, `plan_json`, `final_answer`, `error`, `started_at INT NN`, `finished_at INT`, `pending_kind CHECK(NULL/planner_question/executor_question)`, `pending_step_id`, `pending_question`, `waiting_since INT`, `questions_asked INT NN DEFAULT 0`, `reask_count INT NN DEFAULT 0`, `clarifications_json NN DEFAULT '[]' ✓`, `firewall_verdict CHECK(NULL/ALLOW/SUSPICIOUS)`, `firewall_trace_id` | `agent_runs_session(session_id, started_at)` | agents runtime |
| `agent_messages` | `id INTEGER PK AUTOINCREMENT`, `session_id NN FK`, `run_id FK agent_runs`, `role NN CHECK(user/assistant)`, `content NN`, `created_at INT NN` | `agent_messages_session(session_id, id)` | agents runtime |
| `agent_steps` | `run_id NN FK`, `step_id NN`, `position INT NN`, `task NN`, `depends_on_json NN`, `expected_output NN`, `status NN CHECK(pending/success/failed/skipped)`, `output`, `error`, `started_at`, `finished_at` | PK(run_id, step_id) | agents runtime |
| `tool_aborts` | `id INTEGER PK`, `tool NN`, `request_id`, `reason CHECK(NULL or length≤200)`, `duration_ms INT NN CHECK(≥0)`, `aborted_at INT NN` | `tool_aborts_tool(tool, aborted_at DESC)`, `tool_aborts_aborted_at(aborted_at DESC)` | `mcp/define_tool.ts` → `list-aborts` |
| `trxn_status` | `id TEXT PK` (`<executionId>:<step>`), `chain_id INT NN`, `to_address NN`, `value NN`, `data`, `status NN CHECK(prepared/submitted/confirmed/reverted/mismatch/failed)`, `tx_hash UNIQUE`, `gas_fee`, `gas_used INT`, `block_number`, `nonce INT`, `reason_code`, `asset_symbol DEFAULT 'ETH'`, `balance_before`, `balance_after`, `amount_change`, `balance_changes_json ✓(nullable)`, `created_at NN`, `updated_at NN` | `trxn_status_hash(tx_hash)`, `trxn_status_state(status)` | execution-tickets repo |
| `execution_trxn_reference` | `execution_id NN FK simulation_results ON DELETE CASCADE`, `trxn_id NN FK trxn_status ON DELETE CASCADE`, `step_index INT NN CHECK(1..10)`, `user_id NN`, `session_id NN`, `execution_status NN CHECK(awaiting_approval/approved/executing/succeeded/failed/rejected/expired)`, `step_count INT NN DEFAULT 1`, `executed_steps INT NN DEFAULT 0`, `reason_code`, `expires_at NN`, `created_at NN`, `updated_at NN` | PK(execution_id, step_index); `execution_trxn_ref_user(user_id, created_at DESC)`, `execution_trxn_ref_exec(execution_id)` | execution-tickets → transaction-history, chat-history |
| `user_policy_configs` | `user_id NN`, `wallet_address NN` (lowercase address, or `'*'` = across-wallet), `policy_json NN ✓`, `updated_at NN` | PK(user_id, wallet_address) | user-policy, across-wallet-policy |
| `phonebook_contacts` | `user_id NN`, `name NN`, `address NN`, `created_at NN`, `updated_at NN` | PK(user_id, name) | phonebook |
| `phonebook_blocked` | `user_id NN`, `wallet_id NN` (lowercase or `'*'`), `blocked_address NN` (lowercase), `name NN DEFAULT ''` | PK(user_id, wallet_id, blocked_address); `phonebook_blocked_lookup(user_id, wallet_id)` | phonebook |
| `users` | `user_id TEXT PK` (UUID), `username NN UNIQUE` (normalized lowercase by auth), `password_hash NN` (`scrypt$salt$hash`), `created_at NN` | PK, UNIQUE | `DbUserStore` |
| `user_wallets` | `address TEXT PK`, `user_id NN FK users`, `created_at NN` | `user_wallets_user(user_id)` | `DbUserStore` |

Dropped over time: `orchestrator_runs` (renamed), `execution_tickets`, `execution_ticket_steps`, `execution_results`, `user_across_wallet_limits`.

JSON documents inside `simulation_results.final_json` that the repositories read:
- `$.result`: the `OrchestratorResult`.
- `$.resolvedIntent`.
- `$.steps[].report`.
- `$.handoff.{intentHash, chainId, simulatedBlock, account{type,address}, transactionRequests[], plan}`.
- `$.simulation`.
- `$.error{name, code?, stage?}`.

### 5.2 Vault DB (`core/data/firewall_vault.db`, SQLCipher, `PRAGMA user_version=5`)

The schema is fixed, created once, and never migrated. Python `SQLiteVault` uses the same layout. `created_at` is unix **seconds** stored as REAL. All TEXT identity columns are `COLLATE BINARY`.

| Table | Columns | Constraints |
|---|---|---|
| `web3_placeholders` | `id INTEGER PK`, `user_id`, `session_id`, `prompt_id`, `source CHECK(USER/EXTERNAL)`, `placeholder_name`, `placeholder_value`, `tag CHECK(IN 'ethereum_name','public_address','transaction_hash')`, `created_at REAL` (all NN) | `UNIQUE(user_id, session_id, source, tag, placeholder_name)`, `UNIQUE(user_id, session_id, prompt_id, source, tag, placeholder_value)` |
| `personal_placeholders` | same columns; `tag CHECK(IN 'contact_name','email_id','number','phone_number')` | same uniques |
| `session_placeholder_counters` | `user_id`, `session_id`, `source CHECK`, `tag CHECK(all 7)`, `next_index INT CHECK(>0)` | `PK(user_id, session_id, source, tag)` |
| `tool_resolutions` | `id INTEGER PK`, `user_id`, `session_id`, `source CHECK`, `source_placeholder`, `resolved_placeholder` (`<ResolvedN>`), `resolved_value`, `tag CHECK(all 7)`, `resolver`, `created_at REAL` | `UNIQUE(user_id, session_id, source, source_placeholder)`, `UNIQUE(user_id, session_id, source, resolved_placeholder)` |

The placeholder format is `<Placeholder_{Eth_name|Contact_name|Phone_number|Email_id|Public_address|Transaction_hash|Number}N>`, with N per (user, session, source, tag) starting at 1. Resolutions are `<ResolvedN>`, with N per (user, session, source).

### 5.3 Environment variables read by `config/env.ts`

Duration variables are in ms. `posInt` means coerced positive integer. Paths are resolved against `core/`.

| Variable | Schema | Default | → `AppConfig` |
|---|---|---|---|
| `NODE_ENV` | enum development/test/production | `development` | `nodeEnv` |
| `LOG_LEVEL` | enum trace…fatal | `info` | `log.level` |
| `LOG_PRETTY` | stringbool | `false` | `log.pretty` |
| `LOG_DESTINATION` | enum stdout/stderr | `stderr` | `log.fd` (1/2) |
| `APP_DB_PATH` | path | `./data/app.db` | `appDb.path` |
| `APP_DB_KEYRING_SERVICE` | string ≥1 | `wallet-agent/app-db/v1` | `appDb.keyringService` |
| `APP_DB_BUSY_TIMEOUT_MS` | posInt | 5000 | `appDb.busyTimeoutMs` |
| `APP_DB_STATEMENT_CACHE_SIZE` | posInt | 256 | `appDb.statementCacheSize` |
| `VAULT_DB_PATH` | path | `./data/firewall_vault.db` | `vault.dbPath` |
| `VAULT_KEYRING_SERVICE` | string ≥1 | `input-guardrails/vault/v1` | `vault.keyringService` |
| `VAULT_BUSY_TIMEOUT_MS` | posInt | 5000 | `vault.busyTimeoutMs` |
| `FIREWALL_PROJECT_DIR` | path | `../input_firewall` | `firewall.projectDir` |
| `FIREWALL_PYTHON_BIN` | path | `../input_firewall/.venv/bin/python` | `firewall.pythonBin` |
| `FIREWALL_WORKER_MODULE` | regex python module | `input_guardrails.worker` | `firewall.workerModule` |
| `FIREWALL_PRELOAD_MODEL` | stringbool | `true` | `firewall.preloadModel` |
| `FIREWALL_STARTUP_TIMEOUT_MS` | posInt | 300000 | `firewall.startupTimeoutMs` |
| `FIREWALL_REQUEST_TIMEOUT_MS` | posInt | 150000 | `firewall.requestTimeoutMs` |
| `FIREWALL_SHUTDOWN_TIMEOUT_MS` | posInt | 10000 | `firewall.shutdownTimeoutMs` |
| `FIREWALL_VAULT_RPC_TIMEOUT_MS` | posInt | 10000 | `firewall.vaultRpcTimeoutMs` |
| `FIREWALL_MAX_MESSAGE_BYTES` | posInt | 4194304 | `firewall.maxMessageBytes` |
| `FIREWALL_AUTO_DOWNLOAD_MODEL` | stringbool | `true` | `firewall.model.autoDownload` |
| `FIREWALL_MODEL_DOWNLOAD_MODULE` | regex python module | `input_guardrails.scripts.download_models` | `firewall.model.downloadModule` |
| `FIREWALL_MODEL_REVISION` | 40-hex SHA, optional | unset ("latest main") | `firewall.model.revision` |
| `FIREWALL_MODEL_DOWNLOAD_TIMEOUT_MS` | posInt | 1800000 | `firewall.model.downloadTimeoutMs` |
| `INPUT_GUARDRAILS_*` | any (not in schema) | – | `firewall.passthroughEnv` (forwarded verbatim to Python) |
| `INPUT_GUARDRAILS_MODEL_PATH` | (passthrough) | – | also `firewall.model.path`, resolved against `FIREWALL_PROJECT_DIR` |
| `SIMULATOR_ENABLED` | stringbool | `false` | `simulator.enabled` |
| `SIMULATOR_ANVIL_BIN` | string ≥1 | `anvil` | `simulator.anvilBin` |
| `SIMULATOR_FORK_URL` | http(s) URL, optional (required if enabled) | – | `simulator.forkUrl` |
| `SIMULATOR_CHAIN_ID` | posInt, optional (required if enabled) | – | `simulator.chainId` |
| `SIMULATOR_FORK_BLOCK` | `latest` or decimal | `latest` | `simulator.forkBlockNumber` (bigint or undefined) |
| `SIMULATOR_HOST` | enum 127.0.0.1/localhost | `127.0.0.1` | `simulator.host` |
| `SIMULATOR_PORT` | port | 8545 | `simulator.port` |
| `SIMULATOR_STARTUP_TIMEOUT_MS` | posInt | 30000 | `simulator.startupTimeoutMs` |
| `SIMULATOR_SHUTDOWN_TIMEOUT_MS` | posInt | 5000 | `simulator.shutdownTimeoutMs` |
| `SIMULATOR_POLL_INTERVAL_MS` | posInt | 100 | `simulator.pollIntervalMs` |
| `SIMULATOR_RPC_TIMEOUT_MS` | posInt | 10000 | `simulator.rpcTimeoutMs` |
| `SIMULATOR_RPC_RETRY_COUNT` | int ≥0 | 0 | `simulator.rpcRetryCount` |
| `SIMULATOR_RECEIPT_TIMEOUT_MS` | posInt | 60000 | `simulator.receiptTimeoutMs` |
| `SIMULATOR_RECEIPT_POLL_INTERVAL_MS` | posInt | 50 | `simulator.receiptPollIntervalMs` |
| `SIMULATOR_TIMEOUT_MS` | posInt | 30000 | `simulator.timeoutMs` |
| `SIMULATOR_MAX_RESTARTS` | int ≥0 | 3 | `simulator.maxRestarts` |
| `SIMULATOR_RESTART_WINDOW_MS` | posInt | 300000 | `simulator.restartWindowMs` |
| `SIMULATOR_RESTART_BACKOFF_MS` | int ≥0 | 500 | `simulator.restartBackoffMs` |
| `SIMULATOR_MAX_SESSIONS` | posInt | 4 | `simulator.maxSessions` |
| `SIMULATOR_SESSION_WAIT_MS` | posInt | 10000 | `simulator.sessionWaitMs` |
| `SIMULATOR_SESSION_TIMEOUT_MS` | posInt | 120000 | `simulator.sessionTimeoutMs` |
| `ORCHESTRATOR_LOG_RAW` | stringbool (refused when production) | `false` | `orchestrator.logRaw` |
| `EXECUTION_TICKET_TTL_MS` | posInt | 900000 | `execution.ticketTtlMs` |
| `EXECUTION_CONFIRMATIONS` | posInt | 1 | `execution.confirmations` |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | posInt | 60000 | `execution.receiptTimeoutMs` |
| `EXECUTION_RPC_TIMEOUT_MS` | posInt | 10000 | `execution.rpcTimeoutMs` |
| `RPC_URL_<chainId>` | http(s) URL, validated manually; empty values ignored | – | `execution.rpcUrls[chainId]` |
| `HTTP_TIMEOUT_MS` | posInt | 10000 | `tools.httpTimeoutMs` |
| `HTTP_HOST` | string ≥1 | `127.0.0.1` | `http.host` |
| `HTTP_PORT` | port | 8787 | `http.port` |
| `HTTP_ALLOWED_ORIGINS` | CSV of bare origins (`new URL(o).origin === o`) | `''` → `[]` | `http.allowedOrigins` |
| `HTTP_TRUST_PROXY` | stringbool | `false` | `http.trustProxy` |
| `AUTH_SIWE_DOMAIN` | string, optional | – | `auth.siweDomain` (required by server.ts) |
| `AUTH_CHAIN_IDS` | CSV of ints, optional | – | `auth.chainIds` (required by server.ts) |
| `AUTH_RPC_URL` | http(s), optional | – | `auth.rpcUrl` (required by server.ts) |
| `AUTH_SESSION_TTL_MS` | posInt ≤ 7 days | 43200000 (12 h) | `auth.sessionTtlMs` |
| `CHAT_AGENT_MODULE` | string ≥1 | `../agents/openai-sdk/src/minimal/chat-runtime.ts` | `chat.agentModule` (absolute) |
| `CHAT_MAX_TEXT_CHARS` | posInt ≤ 60000 | 8000 | `chat.maxTextChars` |
| `CHAT_RUN_TIMEOUT_MS` | posInt | 180000 | `chat.runTimeoutMs` |
| `CHAT_MAX_RUNS_PER_USER` | posInt ≤ 20 | 2 | `chat.maxRunsPerUser` |
| `CHAT_MAX_PENDING_FIREWALL` | posInt ≤ 100 | 8 | `chat.maxPendingFirewall` |

Env vars read **outside** `env.ts`, for reference (owned by other modules):
- `AUTH_MAX_FAILED_LOGINS` (default 3) and `AUTH_LOCKOUT_MINUTES` (default 15), read in `http/server.ts`.
- `MCP_POLICY_FILE` and `MCP_PHONE_BOOK_FILE`, read in `mcp/host_runtime.ts`.
- `MCP_HOST_USER_ID` and `MCP_HOST_SESSION_ID` (`agents/openai-sdk/src/config.ts`).
- `ETHERSCAN_API_KEY`, `ABI_FETCH`, `FIAT_FETCH` (tools).
- `MAINNET_RPC_URL` and `SEPOLIA_RPC_URL` (`read_chain_tool`).
- CLI-only: `CHAT_CLIENT_*`, `API_URL`, `DEV_WALLET_PRIVATE_KEY`, `DEV_WALLET_RPC_URL`.
- Test-only: `TEST_PYTHON`, `TEST_LOG_LEVEL`, `RUN_*_E2E`.

### 5.4 Files on disk and the keyring

| Item | Location | Notes |
|---|---|---|
| App DB | `core/data/app.db` (`APP_DB_PATH`) | mode 0600; directory forced to 0700; rollback journal `app.db-journal` only during transactions |
| Vault | `core/data/firewall_vault.db` (`VAULT_DB_PATH`) | same as above |
| App DB key | OS keyring: service `wallet-agent/app-db/v1`, account `sha256(lower(abs path))` | 64-char hex (32 bytes); created only when the DB file is new/empty |
| Vault key | OS keyring: service `input-guardrails/vault/v1`, same account derivation | shared with Python `bootstrap.open_vault`; legacy account (case-preserving hash) copied forward on read |
| `core/.env` | loaded by `node --env-file-if-exists=.env` in npm scripts | template `core/.env.example` |
| Static policy files | `core/config/user-configurables.json`, `core/config/phone-book.json` | templates `*.example.json` |

---

## 6. Interactions with other modules

**F1. HTTP server startup** ([server.ts](../../core/src/http/server.ts))
1. `loadConfig()`, then `setConfig(config)`.
2. `createLogger(config.log, {service:'http'})`, then `setLogger`.
3. `initDatabase()` opens `app.db` (OS keyring key; created with the file if new) and runs `runMigrations(APP_MIGRATIONS)`.
4. `createFirewallContainer(config, logger)` runs `createVaultContainer`: connector open, then `ensureVaultSchema`, then `VaultRepository`. It then builds `InputFirewall({vault})`, which spawns the Python worker and registers the `vault.resolve` handler ([vaultBridge.ts](../../core/src/firewall/vaultBridge.ts)).
5. Builds `Auth({users: new DbUserStore()})`. Wires `userPolicyStore`, `acrossWalletPolicyStore` and `executionTicketStore` into the services. `http/app.ts` wires `chatHistoryRepository` and `transactionHistoryRepository` into the controllers.
6. The agent runtime is loaded in-process. Its `core-db-store` calls `initDatabase(...)`, which is a no-op because the connection is already open.

**F2. Firewall placeholder allocation**
1. The chat service sends the prompt to the Python worker.
2. The worker detects entities and sends `vault.resolve {identities}` back over RPC.
3. `vaultBridge` calls `VaultRepository.resolveMappings`, which validates and runs one IMMEDIATE transaction over the counters and mappings.
4. The commit happens before the RPC reply, so Python only builds `sanitized_prompt` from placeholders that are already persisted.

**F3. Placeholder → resolved value (calculator / reference gate)**
1. The MCP server's `lazyCalculatorGate` calls `createVaultContainer` (writable) on the first use.
2. `chat/reference-gate.ts` and `chat/vault-resolver.ts` look up firewall mappings with `findMappingsByName`, record `<ResolvedN>` rows with `recordResolutions`, and read with `findResolutions`.
3. `ReferenceResolver.resolve` is the transfer-intent consumer of `findResolutions`. In the current code it is instantiated only by tests (§9).

**F4. Orchestrator run → execution ticket** ([record-prepared-run.ts](../../core/src/execution/record-prepared-run.ts))
1. `transaction(() => …)` runs `saveOrchestratorRun(run, raw, context)`, an INSERT into `simulation_results` (`final_json` includes handoff and simulation).
2. If the status is `awaiting_signature`, it calls `createExecutionTicket`: N × (`trxn_status` `prepared` + `execution_trxn_reference` `awaiting_approval`). The nested transaction becomes a savepoint.
3. Both are written or neither is. MCP tools `simulate_transaction` and `simulation_result` also call `saveSimulationResult`, `getSimulationResult` and `listSimulationResultsForUser` directly.

**F5. Execution lifecycle** (execution service via `executionTicketStore`)
1. `get`: expiry is applied on read.
2. `transition` from `awaiting_approval` to `approved`, then to `executing`.
3. Per step, `claimStep(txHash)`: `claimed`, `same`, `step_taken` or `hash_used`.
4. The step watcher uses `listPendingSteps` and then `settleStep` (`confirmed`/`reverted`/`mismatch`), or `releaseStep` to go back to `prepared`.
5. `transition(executing → executing, executedSteps+1)`, and finally to `succeeded`/`failed`.
6. `getExecutionResult` is derived once the ticket is terminal.

**F6. Chat deletion.** `DELETE` chat → `delete_chat_history.controller` → `chatHistoryRepository.deleteSession`. It runs one transaction over the agent tables and, optionally, `execution_trxn_reference`, `trxn_status` and `simulation_results`.

**F7. Transaction history.** `GET` → `transaction_history.controller` (limit 1..200) → `transactionHistoryRepository.listForUser`.

**F8. Policy edits.** `policy.service` (and `scripts/policy.ts`) call `userPolicyStore.update(userId, wallet, change)` or `acrossWalletPolicyStore.update(userId, change)`. The read, validate and upsert happen in one transaction. The orchestrator's policy engine reads these via the policy module.

**F9. MCP tool cancellation.** In `mcp/define_tool.ts`, a tool with `usesDb` whose call is aborted calls `recordToolAbort`. A failure is logged to stderr as `tool_abort_record_failed`. `npm run aborts:list` reads the rows.

**F10. Sign-up / login.** `Auth.signUp` calls `DbUserStore.create`. `logIn` calls `findByUsername` and `listWallets`. `signIn` calls `findById` and `linkWallet`, and `false` from `linkWallet` becomes `WALLET_TAKEN`.

---

## 7. Error model

| Error class | Codes | Raised by | Propagation |
|---|---|---|---|
| `ConfigError` | `issues: string[]` | `loadConfig` (schema, `RPC_URL_*`), also built in `http/server.ts` (`requireServerConfig`, `loginLimits`) | Fatal at startup in server/MCP; also surfaces through `getConfig()` and `getLogger()` on first use |
| `SqlCipherConnectorError` | `UNSAFE_VAULT_PATH`, `VAULT_KEY_MISSING`, `INVALID_VAULT_KEY`, `KEYRING_ACCESS_FAILED`, `KEYRING_ROUNDTRIP_FAILED`, `VAULT_WRONG_KEY_OR_NOT_ENCRYPTED`, `VAULT_ENCRYPTION_INIT_FAILED`, `VAULT_NOT_OPEN`, `VAULT_NOT_FOUND`, `VAULT_DIAGNOSTICS_FAILED` | connector, key provider (used for **both** DBs despite the `VAULT_` prefix) | Thrown from `initDatabase`/`getDb`/any db helper and from `createVaultContainer`; the cause is attached for logs |
| `MigrationError` | `MIGRATION_LIST_INVALID`, `MIGRATION_NAME_MISMATCH`, `DB_NEWER_THAN_CODE`, `MIGRATION_FAILED` | `runMigrations` | Thrown from `initDatabase`; the connector is closed first |
| `VaultError` | `VAULT_SCHEMA_UNSUPPORTED`, `VAULT_INDEX_INVALID`, `DUPLICATE_MAPPING_IDENTITY`, `MAPPING_SCOPE_MISMATCH`, `INVALID_MAPPING_IDENTITY`, `PLACEHOLDER_COUNTER_INVALID`, `PLACEHOLDER_STORAGE_FAILED`, `RESOLUTION_STORAGE_FAILED`, `VAULT_QUERY_FAILED`, `VAULT_QUERY_NOT_READONLY` (`PLACEHOLDER_FORMAT_INVALID` is declared but never thrown in TS) | vault schema and repository | `vaultBridge` maps them to worker RPC errors; reference-gate/resolver wrap lookup failures as `REFERENCE_LOOKUP_FAILED` |
| `ExecutionTicketError` | `not_awaiting_signature`, `run_not_saved`, `invalid_transition` | execution-tickets repo | To the execution service / HTTP execution routes |
| `RunJsonError` | message only | `toJsonString`/`fromJsonString` | Up through save/read run calls and the ticket reads |
| `ReferenceResolverError` | `INVALID_CONTEXT`, `INVALID_REQUEST`, `REFERENCE_LOOKUP_FAILED`, `CHAIN_MISMATCH`, `REFERENCE_NOT_FOUND`, `REFERENCE_AMBIGUOUS`, `REFERENCE_CATEGORY_MISMATCH`, `RESOLVED_VALUE_INVALID`, `RECIPIENT_ZERO_ADDRESS`, `TOKEN_NOT_SUPPORTED`, `AMOUNT_INVALID`, `AMOUNT_PRECISION_EXCEEDED`, `AMOUNT_NOT_POSITIVE`, `AMOUNT_OUT_OF_RANGE` | `ReferenceResolver`, `toBaseUnits` | Rejected promise / throw |
| Plain `Error` / `RangeError` | `'unknown ticket status in database'`, `'unknown step status in database'`, `'ticket run has no transaction requests in final_json'`, `'ticket was not stored'`, `'committed spending cannot be negative'`, `RangeError('ttlMs must be a positive integer')` | repositories | Unchanged |
| better-sqlite3 `SqliteError` | e.g. `SQLITE_CONSTRAINT_PRIMARYKEY`, `SQLITE_BUSY` | all app-DB repositories (not wrapped), e.g. a duplicate `saveOrchestratorRun` | Unchanged to callers |

Repositories return `undefined`, `false` or `{kind:'not_found'}` for expected misses: not found, compare-and-set lost, name taken. They throw only for invariant violations or storage failures.

---

## 8. Tests

| Test file | Verifies |
|---|---|
| [test/helpers.ts](../../core/test/helpers.ts) | Not a test. Provides `StaticKeyProvider` (deterministic key, records `allowCreate` calls), `tempDir` (realpath'd so the connector's symlink check passes), `systemPython()` (TEST_PYTHON → venv → python3 → python), `testConfig(overrides)` (log level `fatal`, auto-download off), `testLogger` |
| [test/vault.repository.test.ts](../../core/test/vault.repository.test.ts) | Vault v5 created encrypted (cipher `sqlcipher`, 0600/0700, unreadable as plain SQLite, key created once); per-category indexes, new indexes on a new prompt, restart at 1 per session, `countRows` and counter values; same-prompt retry reuses; v4 `user_version` rejected (`VAULT_SCHEMA_UNSUPPORTED`); duplicate and mixed-scope rejection with no writes; reopen uses `allowCreate:false`; wrong key → `VAULT_WRONG_KEY_OR_NOT_ENCRYPTED`; read-only container queries but `queryReadOnly('DELETE…')` → `VAULT_QUERY_NOT_READONLY` |
| [test/reference-resolver.test.ts](../../core/test/reference-resolver.test.ts) | Native transfer in wei; ERC-20 calldata with config decimals; rejects raw values, extra fields and unknown kinds; invalid context; scope isolation (user/session/source); category mismatch; invalid and zero recipients; unsupported token per chain; lookup failure → `REFERENCE_LOOKUP_FAILED`; `toBaseUnits` edge cases; `CHAIN_MISMATCH`; `REFERENCE_AMBIGUOUS`; deterministic UUIDv8 `requestId` |
| [test/unit/repositories/execution-tickets.repository.test.ts](../../core/test/unit/repositories/execution-tickets.repository.test.ts) | Ticket from an `awaiting_signature` run (fields, simulation, TTL); rejects non-awaiting runs, duplicates, `ttlMs=0`, unsaved runs (`run_not_saved`); state machine and compare-and-set; `executedSteps` monotonic; expiry only before approval; reason codes sanitized to `invalid_reason_code`; plan kept; claim/settle and derived results for succeeded, rejected, failed and expired; `listExecutionResults` filtering. (Its "no JSON column on execution_tickets" assertion passes trivially because the table no longer exists after v24.) |
| [test/unit/repositories/orchestrator-runs.migration.test.ts](../../core/test/unit/repositories/orchestrator-runs.migration.test.ts) | v6 folds `result_json` into `final_json`; v13 makes complete, bare and orphan tickets readable from the run; v14 backfills only final tickets with ordered steps; v24 rename plus data copy into `trxn_status`/`execution_trxn_reference` and old tables dropped |
| [test/unit/repositories/orchestrator-runs.repository.test.ts](../../core/test/unit/repositories/orchestrator-runs.repository.test.ts) | `toJsonString`/`fromJsonString` (bigint, undefined, error redaction, cycles, length cap, invalid JSON); save and read for success, simulation failure (no hash, redacted error), write-once, post-policy, pre-policy and pre-batch denials, resolver failure; list per user newest first with limit; `json_valid` CHECK; only `raw_json` and `final_json` remain as JSON columns |
| [test/unit/repositories/user-policy.migration.test.ts](../../core/test/unit/repositories/user-policy.migration.test.ts) | v17 copies policies with `wallet_id=lower(user_id)` and allows several wallets per user; v19 moves across-wallet limits to `wallet_id='*'` and drops the old table; applying v19–v25 returns `[19..25]` |
| [test/unit/phonebook/database.test.ts](../../core/test/unit/phonebook/database.test.ts) | Contact CRUD with duplicate rejection; block/unblock/list/isBlocked including the `'*'` global block, per-user isolation and name update on re-block |

All DB tests use temp-dir encrypted files with `StaticKeyProvider`, or plain `:memory:` databases for the migration tests. They never touch the OS keyring.

---

## 9. Notes & observations

**Root-level stray files**
- [/reference-resolver.ts](../../reference-resolver.ts) is **byte-identical** to `core/src/reference-resolver.ts` (`diff` reports no differences).
- [/auth.ts](../../auth.ts) (173 lines) is an **older version** of `core/src/auth.ts` (370 lines). Differences:
  - The root version is wallet-only SIWE login: `userId` is the lowercase wallet address.
  - It has no `UserStore`/`UserRecord`/`LoginResult`/`InMemoryUserStore`, no `signUp`/`logIn`/password hashing (scrypt), no lockout, and none of the codes `USERNAME_TAKEN`/`CREDENTIALS_INVALID`/`ACCOUNT_LOCKED`/`WALLET_TAKEN`.
  - Its `signIn(message, signature, accountType)` takes no `loginToken`.
  - Logout adds the session to a `#revoked` set instead of deleting its tokens, and it has no `#sweep()` expiry sweeping.
- Both root files import `./repositories/vault/index.js`, which does not exist at the repo root, so they cannot compile there. Both were committed in `30d0884` ("ft:add auth and reference resolver").

**Stale comments and naming after migration 24**
- These comments still describe the pre-v24 tables (`execution_tickets`, `execution_ticket_steps`, `execution_results`, `orchestrator_runs`), while the SQL uses `execution_trxn_reference`/`trxn_status`/`simulation_results`:
  - the header of `chat-history.repository.ts`;
  - the header and `ListTransactionsInput` comments of `transaction-history.repository.ts`;
  - the doc comment of `run-json.ts` (`orchestrator_runs`);
  - `record-prepared-run.ts`.
- In `chat-history`, `DeletedCounts.transactions.results` is always `0`. `tickets` counts reference rows, one per step, not tickets. `USER_TICKETS` is an unused constant.
- The indexes on `simulation_results` keep the names `orchestrator_runs_user` and `orchestrator_runs_request`.
- `trxn_status_hash` duplicates the implicit unique index on `tx_hash`.

**Migration 24 data handling**
- Only tickets that had at least one `execution_ticket_steps` row are carried over (inner `JOIN`). Tickets with no submitted step (for example `awaiting_approval` or `rejected` before sending) are dropped with `execution_tickets`.
- Migrated `trxn_status.to_address` is filled from `execution_tickets.account_address` (the sender account), and `value` is `'0'`.
- `execution_results` is dropped without copying. Results are now computed on read (`getExecutionResult`).

**Other migration and schema quirks**
- Migration 22 is named `agent_chat_ownership` but adds `firewall_verdict`/`firewall_trace_id`.
- The v15 comment says `agent_sessions.user_id` is the lowercase wallet address. Since v21 user IDs are UUIDs.
- `calculator_references.name` is still a global `PRIMARY KEY` after v25 scoping, so the same name cannot exist in two sessions.

**Wrong migration numbers in comments**
- `users/database.ts` says "migration v13"; it is v21.
- `phonebook/database.ts` says "migration v12"; it is v20.

**Dead or unused code**
- `createReferenceResolver` (container.ts) has no caller. `ReferenceResolver` is instantiated only in tests.
- `phonebook/index.ts` is never imported.
- `InMemoryPolicyUsageRepository` has no caller in `core/src`.
- `vaultKeyringAccount` is a deprecated alias.
- `VaultError` code `PLACEHOLDER_FORMAT_INVALID` is never thrown in TS.

**Docs vs code**
- The `LoggerOptions.fd` comment says "1 (stdout, default)", but the default is `config.fd`, which defaults to stderr (2).
- The `.env.example` header says "Never put encryption keys here", consistent with the keyring design.
- `.env.example` omits `NODE_ENV`, `AUTH_MAX_FAILED_LOGINS` and `AUTH_LOCKOUT_MINUTES`.
- `env.ts` comments call `HTTP_HOST`/`HTTP_PORT` "optional", but both have defaults; only the `AUTH_*` trio is enforced by `server.ts`.
- `package.json` script `propose` points to `scripts/propose.ts`, which does not exist.
- The `query-vault.ts` usage header does not document `--app`.
- `seed-dev-data.ts` inserts `calculator_references` without `user_id`/`session_id`. Per the v25 comment, such rows are not readable by the scoped calculator tool.

**Connector behaviour worth knowing**
- `SqlCipherConnector` error codes are `VAULT_*`-prefixed but are also used for the app DB.
- A writable open always runs `chmod 0700` on the data directory.
- A zero-byte existing file is treated as "new", so a key may be created for it.
- `initDatabase` ignores all options if a connection is already open. A second caller with a different config or path in the same process silently gets the first connection, which is what the in-process agent relies on.

**Other**
- `transitionExecutionTicket` updates all step rows of an execution, because the status is duplicated per step. `transaction-history` reads one arbitrary row per execution via a bare-column `GROUP BY`.
- Placeholder reuse in the vault is per prompt, not per session: the same value in a later prompt gets a new index, as asserted by the tests.
