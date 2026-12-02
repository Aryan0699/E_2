# MCP tool server (`wallet-tools`, stdio)

## 1. Purpose & scope

`core/src/mcp` is the Model Context Protocol server through which the agent runtime's LLM reaches every wallet tool. It is a stdio MCP server named `wallet-tools` (version `1.0.0`) built on `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport`). It registers **17 tools** from one registry. `defineTool` wraps every tool so that results and errors share one shape, cancellation is handled uniformly, and the per-call signed-in user is taken from the request's `_meta`. `host_runtime.ts` is the trusted composition layer: it gives the transaction/conversion/swap/calculator/resolve/extract tools the runtimes they need and an identity the model cannot set.

**Layout change.** Commit `13ab463` moved the former `core/src/tools/` folder into `core/src/mcp/mcp_tools/` (adapters and implementations side by side). `core/src/tools/` no longer exists. The implementations (calculator, fiat, ABI, extract, read_chain) are described in [tools.md](tools.md). The former `resolve_tool` package was removed; `resolve.ts` now resolves contact/ENS references itself (section 4.7.4). Exact conversion, swaps and the token registry are specified in [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md); the host-side review/publication workflow that sits above `simulate_transaction` is in [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md).

| File | Lines | Role |
|---|---|---|
| [server.ts](../../core/src/mcp/server.ts) | 44 | Process entry: builds `McpServer`, registers tools, `configureHostRuntimes({warmUpFirewall:true})`, shutdown, stdio |
| [registry.ts](../../core/src/mcp/registry.ts) | 196 | `tools: ToolDef[]`: the 17 `defineTool(...)` entries |
| [define_tool.ts](../../core/src/mcp/define_tool.ts) | 140 | `defineTool` wrapper: host-scope parsing, serialization, error mapping, abort reporting |
| [host_context.ts](../../core/src/mcp/host_context.ts) | 53 | Per-call caller identity from `_meta["wallet-agent/host"]` (`AsyncLocalStorage`) |
| [host_runtime.ts](../../core/src/mcp/host_runtime.ts) | 482 | Wiring: identity resolution, lazy orchestrator/simulator, execution service, vault gate, Autopay-aware account selection |
| [utils/errors.ts](../../core/src/mcp/utils/errors.ts) | 380 | `ToolError`, `ERROR_CATALOG`, cancellation helpers |
| [mcp_tools/build_txn.ts](../../core/src/mcp/mcp_tools/build_txn.ts) | 98 | Native ETH transfer step |
| [mcp_tools/build_smart_txn.ts](../../core/src/mcp/mcp_tools/build_smart_txn.ts) | 157 | Annotated contract-call step |
| [mcp_tools/swap_tokens.ts](../../core/src/mcp/mcp_tools/swap_tokens.ts) | 189 | Uniswap V3 swap builder |
| [mcp_tools/to_base_units.ts](../../core/src/mcp/mcp_tools/to_base_units.ts) | 245 | Exact base-unit conversion |
| [mcp_tools/lookup_token.ts](../../core/src/mcp/mcp_tools/lookup_token.ts) | 114 | Token/Uniswap registry |
| [mcp_tools/reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) | 181 | Reference-based float calculator adapter |
| [mcp_tools/calculator_relational.ts](../../core/src/mcp/mcp_tools/calculator_relational.ts) | 400 | Calculator lexer/parser/evaluator |
| [mcp_tools/resolve.ts](../../core/src/mcp/mcp_tools/resolve.ts) | 207 | Contact/ENS resolution to a public-address placeholder |
| [mcp_tools/contract_reference.ts](../../core/src/mcp/mcp_tools/contract_reference.ts) | 36 | `contract_references` lookup (chain-aware) |
| [mcp_tools/fiat_fetch.ts](../../core/src/mcp/mcp_tools/fiat_fetch.ts) + [fiat_exchange_rate.ts](../../core/src/mcp/mcp_tools/fiat_exchange_rate.ts) | 11 + 213 | CoinGecko rate |
| [mcp_tools/get_abi.ts](../../core/src/mcp/mcp_tools/get_abi.ts) + [get_abi_fetch_standalone.ts](../../core/src/mcp/mcp_tools/get_abi_fetch_standalone.ts) | 26 + 273 | Etherscan ABI |
| [mcp_tools/get_sol_code.ts](../../core/src/mcp/mcp_tools/get_sol_code.ts) | 306 | Etherscan source (self-contained) |
| [mcp_tools/read_chain.ts](../../core/src/mcp/mcp_tools/read_chain.ts) + [read_chain_tool/](../../core/src/mcp/mcp_tools/read_chain_tool/) | 51 | `read_chain`: wrapper that saves balances/tx values as number references, over the reader package |
| [mcp_tools/extract.ts](../../core/src/mcp/mcp_tools/extract.ts) + [extract/](../../core/src/mcp/mcp_tools/extract/) | 117 | Web/API text extraction with firewall scan hook |
| [mcp_tools/propose_transaction.ts](../../core/src/mcp/mcp_tools/propose_transaction.ts) | 283 | Orchestrator `prepare()` + record run/ticket (legacy handoff path) |
| [mcp_tools/simulate_transaction.ts](../../core/src/mcp/mcp_tools/simulate_transaction.ts) | 9 | `propose_transaction` with `mode:'simulate'` (dry run, stores `simulation_results`) |
| [mcp_tools/simulation_result.ts](../../core/src/mcp/mcp_tools/simulation_result.ts) | 98 | Look up/list stored simulations |
| [mcp_tools/execution_status.ts](../../core/src/mcp/mcp_tools/execution_status.ts) | 45 | Ticket status |
| [mcp_tools/execution_transactions.ts](../../core/src/mcp/mcp_tools/execution_transactions.ts) | 78 | Per-step ticket status |
| [mcp_tools/README.md](../../core/src/mcp/mcp_tools/README.md) | 41 | Moved from `core/src/tools/README.md`; documents the `extract` firewall hook (parts stale) |
| [scripts/check-mcp.ts](../../core/scripts/check-mcp.ts) | 103 | `npm run mcp:check` smoke test over real stdio |
| tests in [core/test/mcp/](../../core/test/mcp/) | cancellation 432, execution-tools 336, extract-firewall 273, reference-calculator 398, resolve 224, sim-exec-tools 466, to-base-units 293 | See section 8 |

## 2. Architecture

```mermaid
flowchart TD
  A[agents/openai-sdk: turnTools / withReferenceGate / withHostMeta] -->|stdio JSON-RPC tools/call + _meta wallet-agent/host| S[server.ts McpServer wallet-tools x17]
  S --> D[define_tool.ts: parseCallHost, callHostScope, error mapping]
  D --> T[mcp_tools handlers]
  T --> HR[host_runtime.ts runtimes]
  HR --> V[(vault DB: placeholders, number counter)]
  HR --> O[orchestrator.prepare + ForkSessionPool simulator]
  HR --> X[ExecutionService read-only]
  HR --> R[(app DB: simulation_results, reference_origins, contract_references)]
  T --> EXT[external: Etherscan, CoinGecko, chain RPC, ENS RPC, web via Playwright]
```

Process launch: `StdioToolProvider` spawns `node --env-file-if-exists=.env --import tsx src/mcp/server.ts` with `cwd = core/`, so the server loads `core/.env` itself. Logs go to stderr; stdout is protocol only. The agent's `toolFilter` (static allowlist) hides non-allowlisted tools from the model.

Tool dispatch per call: SDK validates arguments against `z.object(shape)` (plain, non-strict object) → `ToolDef.run(args, {signal, requestId, _meta})` → `throwIfAborted` → `parseCallHost(_meta)` → `callHostScope(host, handler)` → serialize result as pretty JSON text (strings pass through) → `throwIfAborted` again. Errors become `{isError:true, content:[{text: JSON {error}}], structuredContent:{error}}` via `toToolError` / `cancelled`.

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Used by |
|---|---|---|
| `ToolError`, `ErrorCode`, `cancelled`, `throwIfAborted`, `withTimeout`, `abortable` | `utils/errors.ts` | every tool and the read_chain reader package |
| `defineTool`, `ToolContext`, `ToolDef` | `define_tool.ts` | `registry.ts`, `read_chain_tool/src/mcp/read-chain-tool.ts` |
| `currentCallHost`, `HOST_META_KEY` | `host_context.ts` | tools that need the caller (`to_base_units`, `reference_calculator`) and `host_runtime.ts`; value duplicated as a string in `agents/openai-sdk/src/adapters/resolving-mcp-server.ts` |
| `parseVaultNumber`, `saveNumberReference` | `reference_calculator.ts` | `read_chain.ts`, `core/scripts/seed-test-placeholders.ts` |
| `lookupToken`, `TOKENS`, `SWAP_CONTRACTS` | `lookup_token.ts` | `swap_tokens.ts`, `to_base_units.ts`, `simulator`/`policy` consumers |
| `ExecutionStep` schema consumers | `domain/execution-intent.ts` | agent adapter validates builder output |
| the process itself | `server.ts` | spawned by `agents/openai-sdk` and `scripts/check-mcp.ts` |

### 3b. Imports

`@modelcontextprotocol/sdk`, `zod` 4, `viem`, `crawlee`/Playwright (extract); core modules `config/env`, `db`, `logger`, `repositories/{tool-aborts,execution-tickets,orchestrator-runs,reference-origins,user-policy,across-wallet-policy,transaction-spending,vault}`, `orchestrator`, `orchestrator/adapters/policy-engine.adapter`, `simulator`, `execution`, `chat/{agent-runtime,reference-gate}`, `container` (vault and firewall containers), `phonebook/database`, `autopay/*` (wallet selection), `domain/*`, `transactions/intent-review` (types), `math/exact-arithmetic`.

## 4. Per-file reference

### 4.1 `server.ts`

Registers every `tools` entry (`registerTool(name, {description, inputSchema: shape}, tool.run)`), calls `configureHostRuntimes({warmUpFirewall: true})` and logs a stderr line `wallet-tools: transaction tools enabled (swap_tokens, propose_transaction, simulate_transaction, simulation_result, execution_status, execution_transactions; identity: per-call signed-in user only | per-call user, else MCP_HOST_*)` or `... disabled: <reason>`. `SIGINT`/`SIGTERM`/stdin `end` run `host.close()` then `process.exit(0)`. Finally connects `StdioServerTransport` and logs `wallet-tools running with N tool(s)`.

### 4.2 `registry.ts` — the 17 tools

| # | name | usesDb | handler |
|---|---|---|---|
| 1 | `swap_tokens` | true | `swapTokens` |
| 2 | `build_txn` | true | `buildTxn` |
| 3 | `build_smart_txn` | true | `buildSmartTxn` |
| 4 | `get_sol_code` | true | `getSolCode` |
| 5 | `resolve` | true | `resolveMcp` |
| 6 | `fiat_fetch` | false | `fiatFetch` |
| 7 | `lookup_token` | false | `lookupTokenMcp` |
| 8 | `to_base_units` | true | `toBaseUnits` |
| 9 | `reference_calculator` | true | `referenceCalculator` |
| 10 | `get_abi` | false | `getAbi` |
| 11 | `read_chain` | true | `readChain` |
| 12 | `extract` | false | `extract` |
| 13 | `simulate_transaction` | true | `simulateTransaction` |
| 14 | `propose_transaction` | true | `proposeTransaction` |
| 15 | `execution_status` | false | `executionStatus` |
| 16 | `simulation_result` | false | `simulationResult` |
| 17 | `execution_transactions` | false | `executionTransactions` |

There is **no `execute_txn` tool** in the registry; publication is host code (see reviewer spec). `usesDb` only controls whether an aborted call is also recorded in `tool_aborts`; it does not describe actual DB use (`execution_status`, `simulation_result`, etc. read the DB without the flag).

### 4.3 `define_tool.ts`

Unchanged in structure: `run(args, extra)` → `throwIfAborted` → `parseCallHost` (malformed host → `INTERNAL_ERROR`, absent host allowed) → `callHostScope` → `throwIfAborted` → text (`JSON.stringify(result, null, 2)` unless string); no `structuredContent` on success. On any throw: `err = signal.aborted ? cancelled(e) : toToolError(e)`, payload `{...err.toPayload(), requestId: randomUUID()}`, stderr JSON line `{level, tool, ...error, causes: causeChain(...)}` (full cause chain, server side only), and `reportAbort` for `CANCELLED` (writes `tool_aborts` for `usesDb` tools; failures are logged, never change the result; reasons single-lined and capped at 200 chars).

### 4.4 `host_context.ts`

`CallHostSchema` (non-strict zod): `{executionMode?: 'wallet'|'autopay', autopaySessionRef?: /^[0-9a-f]{64}$/, userId, chatSessionId (1-1024 chars), walletAddress?: 0x40-hex, walletChainId?: positive safe int, turnId?}`. `parseCallHost` returns `undefined` (no key), `null` (present but invalid, which `defineTool` turns into an error so a broken host never falls back to another identity) or the parsed host. The model controls `arguments` only, never `_meta`. `turnId` is parsed but only logged/used by `resolveCallIdentity` into `HostContext`.

### 4.5 `host_runtime.ts`

`configureHostRuntimes(options)` never throws. Order:

1. `readHostIdentity(env)` → optional CLI fallback identity from `MCP_HOST_*` (user + session required, chain/account optional). Chat startup clears `mcp.env`, so in chat there is no fallback and every call needs `_meta`.
2. `lazyCalculatorGate()`: on first use opens the vault container writable and builds a `ReferenceGate` with `saveNumberPlaceholder` (reserves `<Placeholder_NumberN>` from the vault counter).
3. Configures, regardless of the transaction runtimes: `resolve` (`getIdentity` requires a connected wallet; vault; `getContact`), `reference_calculator` (gate, save, `recordOrigin`, `getOrigin` on `reference_origins`), and `extract` (lazy firewall container; scope from the call identity).
4. `loadConfig(env)`; failure returns `enabled:false` (read-only tools keep working; transaction tools fail closed); otherwise `setConfig`, stderr logger.
5. `createExecutionService` (ticket store + configured chain verifier) — only `getTicket`/`reject` are used by tools.
6. `lazyOrchestrator`: builds on first `prepare`: requires `SIMULATOR_ENABLED`, `SIMULATOR_FORK_URL`, `SIMULATOR_CHAIN_ID` else `INTERNAL_ERROR`; opens the DB; creates a `ForkSessionPool` (`maxSessions`, `acquireTimeoutMs = SIMULATOR_SESSION_WAIT_MS`, `stepTimeoutMs = SIMULATOR_TIMEOUT_MS`, `sessionTimeoutMs`, restart limits) and kills session pids on process exit. Orchestrator dependencies: **pass-through resolver** (steps must already hold real addresses/wei; `normalizeSteps` converts dotted values with `parseEther`), **allow-all access layer**, the real policy adapter (user policy, across-wallet limits, phone-book blocked addresses, spending history; `onNotEvaluated` info log; `onDecision` logs `{stage, stepIndex}` only), the simulator pool, and refusal stubs for approval and wallet execution (MCP tools can only call `prepare()`).
7. `getAccount(chainId)`: the per-call SIWE account; in **Autopay mode** the account of the matching active Autopay session wallet (`selectAutopayWallet` with owner/session/network checks, else `AUTOPAY_SESSION_INVALID`).
8. Configures `swap_tokens` (`getAccount`, `getChainId`, `getRpcUrl = config.execution.rpcUrls[chainId]`), `to_base_units` (gate, save, origins, same RPC lookup), `propose_transaction`/`simulate_transaction` (`createProposeTransactionRuntime`), `simulation_result`, `execution_status`, `execution_transactions`.

`resolveCallIdentity(fallback)` builds `HostContext {userId, sessionId, walletId (lower-cased wallet or user id), source:'USER', turnId?, executionMode?, autopaySessionRef?}` from `currentCallHost()`; otherwise the CLI fallback; otherwise `INTERNAL_ERROR`. `TRANSACTION_TOOLS` (startup log only): `swap_tokens, propose_transaction, simulate_transaction, simulation_result, execution_status, execution_transactions`.

`close()` (idempotent): simulator sessions, extract firewall, calculator gate, resolve vault, `closeDatabase()`.

### 4.6 `utils/errors.ts`

Catalog and helpers as before. New catalog codes since the old spec: `INSUFFICIENT_FUNDS` (invalid_input), `AUTOPAY_SESSION_INVALID` (conflict), `RESULT_SAVE_FAILED`; unchanged helpers `invalidInput`, `cancelled`, `throwIfAborted`, `withTimeout`, `abortable`, `toToolError`.

### 4.7 Tool catalogue

"Host identity: yes" means the handler reads `currentCallHost()` or an injected `getContext()`.

#### 4.7.1 `build_txn`
Input `{to: string (0x address, saved reference, or `contract_references` name), value: /^\d+(\.\d{1,18})?$/ (decimal ETH), chainId?, account?}`. Resolves non-address `to` through `getContractAddress(to, chainId)` (chain-aware table lookup). Zero value rejected. Output `{kind:'native_transfer', to, value: decimal wei, data:'0x', chainId?}`. Logs the decimal ETH amount and wei to stderr ([build_txn.ts:89](../../core/src/mcp/mcp_tools/build_txn.ts)). In chat the agent adapter queues this privately and hides it from the model. Errors: `INVALID_INPUT`, `REFERENCE_NOT_FOUND|LOOKUP_FAILED|DATA_INVALID`.

#### 4.7.2 `build_smart_txn`
Input `{to, value: nullable ETH decimal, function_name, input_types[], output_types[]|null, parameters[], parameter_tags? (string array, free-form lowercase names), chainId?, account?}`. Builds `function name(types) returns (...)` with `parseAbi`, coerces strings to ABI types (arrays/tuples as JSON, large ints must be quoted), `encodeFunctionData`, then `decodeAnnotatedCall` to verify the annotations canonically describe the bytes (address tags need an address param, amount tags a uint). Output `{kind: 'erc20_transfer' (exact `transfer` with value 0) | 'contract_call', to, data, value: decimal wei, call: {function_name, input_types, parameter_tags}, chainId?}`. Tag names are model assertions (see section 9). Logs the amount to stderr ([build_smart_txn.ts:148](../../core/src/mcp/mcp_tools/build_smart_txn.ts)). Errors add `INVALID_FUNCTION_SIGNATURE`, `ENCODING_FAILED`.

#### 4.7.3 `get_sol_code`
Unchanged: Etherscan v2 `getsourcecode` (`ETHERSCAN_API_KEY`), proxy implementation first, optional single-function extraction, plain-text output, `HTTP_TIMEOUT_MS`. Self-contained 306-line file.

#### 4.7.4 `resolve`
Input `{name: string (1-256), chainId?}` (strict). The caller is `resolveCallIdentity` (requires a wallet). Cases: `<PlaceholderNameN>` (detected person) → `{status:'NEEDS_INPUT'}`; other bracketed forms except contact/ENS references → `UNSUPPORTED_INPUT`; ENS (`<Placeholder_Eth_nameN>` mapped through the vault, or a literal containing `.`) → `resolveEnsAddress` (viem `normalize`, mainnet client; with `chainId != 1` tries the chain-specific coinType then falls back to the L1 address); contact reference (`<PlaceholderContactNameN>` / `Placeholder_Name|Contact_name`) → vault value looked up in the phonebook (`getContact(userId, name)`). On success the resolved address is stored as a new `<Placeholder_Public_addressN>` via `vault.addPhonebookAddress` and only the placeholder and a message are returned. Statuses: `SUCCESS`, `NOT_FOUND`, `NEEDS_INPUT`, `INVALID_NAME`, `RPC_ERROR`, `UNSUPPORTED_INPUT`. ENS lookups use `getPublicClient(1)` (`RPC_URL_1`/`MAINNET_RPC_URL`) and, as fallback, `https://1rpc.io/eth` and `https://ethereum.publicnode.com` ([resolve.ts:40-47](../../core/src/mcp/mcp_tools/resolve.ts)) — ENS names are sent to those public RPCs. `resolve` is configured by `host_runtime.ts` (the old claim that it is unwired is obsolete).

#### 4.7.5 `fiat_fetch`, 4.7.10 `get_abi`
Unchanged adapters: `fetchExchangeRate(base_asset, target_asset)` (CoinGecko, `FIAT_FETCH`) and `extractContractAbi(contract_address, tag, {chainId})` (Etherscan v2, `ABI_FETCH`, EIP-1967 proxy resolution). See [tools.md](tools.md).

#### 4.7.6 `lookup_token`, 4.7.7 `to_base_units`, 4.7.8 `swap_tokens`
See [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md). `lookup_token` is local data only; `to_base_units` and `swap_tokens` use the trusted host runtime (account, chain, RPC URL).

#### 4.7.9 `reference_calculator`
Input `{expression}`. Operands: `<Placeholder_NumberN>` references **and raw numeric literals** (the lexer accepts numbers; the old "references only" statement is obsolete); operators `+ - * / ^` and comparisons `> >= < <= == !=`, IEEE-754 doubles. References resolve through the reference gate. If the outermost operator is a comparison (one outside all parentheses), the result is returned in plain view as `{satisfied: true|false, expression}`; nothing is saved and no origin is recorded. Otherwise (a comparison inside parentheses counts as 1/0, e.g. `(a > b) * 5`) the result is saved with `formatCalcArg` and returned as `{reference, expression}`, and an origin record `{tool:'reference_calculator', input:{expression}, inputRefs}` is saved. Expressions containing a `to_base_units` reference are rejected. Scope: `currentCallHost()` else the CLI fallback. Results of this tool are not exact (see [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md)).

#### 4.7.11 `read_chain`
Wrapper over the reader package: after `readChainRaw`, `account_read` balance and `transaction_read` value are replaced by saved number references (`saveNumberReference(Number(value))`, [read_chain.ts:28](../../core/src/mcp/mcp_tools/read_chain.ts)). Without a chat scope raw values are returned. Other operations (`contract_read`, `block_read`, `event_logs`, `storage_read`) return raw data.

#### 4.7.12 `extract`
`{urls: string[1..5], max_pages?: 1..10}`; up to 100 000 characters per page; the concatenated content is scanned by the Input Firewall (source `EXTERNAL`) but **the verdict and sanitized text are not used**: pages are returned as extracted ([extract/extract.ts:176](../../core/src/mcp/mcp_tools/extract/extract.ts), [extract.ts:83-113](../../core/src/mcp/mcp_tools/extract.ts)). `assertUrlAllowed` only checks the scheme ([extract/extract.ts:34](../../core/src/mcp/mcp_tools/extract/extract.ts)).

#### 4.7.13 `propose_transaction` and `simulate_transaction`
Input (`ProposeTransactionSchema`, strict): `{mode?: 'simulate'|'propose' (default propose), chainId?, account?: {type, address}, steps: [{kind, to, value, data?, call?, gas?, nonce?, dependsOn?, fees?}] (min 1, no maximum)}`. Step kinds come from `ExecutionStepSchema` (`native_transfer`, `erc20_transfer`, `contract_call`). `simulate_transaction` is the same schema minus `mode` and calls `proposeTransaction({... mode:'simulate'})`. Host account/chain win over model input (mismatching `account` → `INVALID_INPUT`); the host makes the request id; a missing chain/account is an error. Flow: parse → runtime → `getContext()` → `buildProposedIntent` (dotted values `parseEther`d) → `orchestrator.prepare` → `throwIfAborted` → either `saveSimulationResult` (mode simulate, returns `toSimulationView` = `simulation_passed` + digest) or `recordPreparedRun` (orchestrator run + ticket for `awaiting_signature`) → if aborted while saving, void the ticket (`execution.reject`, `run_cancelled`) and throw `CANCELLED`. Results are model-safe digests (codes, statuses, step indexes). **In reviewed chat the model calls `simulate_transaction({})`**; the agent adapter, not the model, supplies steps/chain/account ([agents.md](agents.md)). `propose_transaction` stays as a compatibility path and re-simulates.

#### 4.7.14 `execution_status`, `execution_transactions`, `simulation_result`
Read-only, owner-scoped (a foreign or unknown id gives the same `TICKET_NOT_FOUND`/`SIMULATION_NOT_FOUND`). `execution_status` → `{ticketId, status, stepCount, executedSteps, reasonCode}`. `execution_transactions` → status plus `transactions[{stepIndex, status, reasonCode}]` for every step 1..stepCount (the former 10-step cap was removed); step statuses `awaiting_wallet|skipped|failed|submitted|confirmed|reverted|mismatch`, missing = `not_sent`, anything else `unknown`; no hashes/gas/balances. `simulation_result` takes `simulationId` (a simulation or ticket id) or lists up to 10 recent; `kind` is `proposal` when a ticket exists else `dry_run`.

### 4.8 `scripts/check-mcp.ts`

`npm run mcp:check` spawns the server over real stdio and runs smoke checks. Its `EXPECTED_TOOLS` list has 12 names (`build_txn, build_smart_txn, get_sol_code, resolve, fiat_fetch, reference_calculator, to_base_units, get_abi, read_chain, extract, propose_transaction, execution_status`) and omits `swap_tokens`, `lookup_token`, `simulate_transaction`, `simulation_result`, `execution_transactions`; it is not part of `npm test`.

## 5. Protocols & data formats

- **Transport**: MCP over stdio; `tools/list`, `tools/call`; cancellation via `notifications/cancelled` aborts `extra.signal`.
- **Host identity on the wire**: `params._meta["wallet-agent/host"] = {userId, chatSessionId, executionMode?, autopaySessionRef?, walletAddress?, walletChainId?, turnId?}`; never from arguments, never raw Autopay tokens (only the hash reference).
- **Success**: `{content:[{type:'text', text}]}`; **error**: `{isError:true, content:[text JSON {error:{code,message,category,retryable,hint?,details?,requestId}}], structuredContent:{error}}`. SDK-level schema failures return `MCP error -32602 ...` text without the envelope.
- **Environment read by this module**: `MCP_HOST_*` (CLI fallback), `MCP_POLICY_FILE`/`MCP_PHONE_BOOK_FILE` (mentioned only in a stale header comment of `host_runtime.ts`; code reads policy from the DB stores), all `loadConfig` keys (`SIMULATOR_*`, `EXECUTION_*`, `APP_DB_PATH`, `VAULT_DB_PATH`, `LOG_LEVEL`, `HTTP_TIMEOUT_MS`, `RPC_URL_<id>` via `config.execution.rpcUrls`), tool-specific `FIAT_FETCH`, `ABI_FETCH`, `ETHERSCAN_API_KEY`, `RPC_URL_<id>`/`SEPOLIA_RPC_URL`/`MAINNET_RPC_URL` for `read_chain`/ENS.
- **Process launch by the agent** ([stdio-tool-provider.ts](../../agents/openai-sdk/src/adapters/stdio-tool-provider.ts)): `MCPServerStdio` with `clientSessionTimeoutSeconds: 30`, only `DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` (+ `mcp.env`) added to the SDK default environment, allowlist via `createMCPToolStaticFilter`.
- **Timeouts**: fiat/ABI/source `HTTP_TIMEOUT_MS` (10 000), swap RPC client 15 000, decimals RPC 10 000, extract 60 s total/20 s navigation, `read_chain` viem transport 15 000 with 2 retries, simulator `SIMULATOR_TIMEOUT_MS` 30 000 per step.

## 6. Interactions with other modules

1. **Agent adapter** → every call goes `withReferenceGate` (resolve placeholders in arguments, mask output) → `withHostMeta` → stdio. `SELF_RESOLVING_TOOLS = {reference_calculator, to_base_units, resolve}` receive placeholders unchanged and resolve them themselves.
2. **Reviewed chat**: builders (`build_txn`, `build_smart_txn`, `swap_tokens`) return unsigned steps to the adapter, which queues them privately; `simulate_transaction` is invoked with host-supplied steps, then review and publication happen in core code ([reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md)).
3. **Vault**: placeholders are scoped by user and chat; new references (`<Placeholder_NumberN>`, `<Placeholder_Public_addressN>`) are allocated from the same counters as the firewall.
4. **Reference origins**: `reference_calculator` and `to_base_units` record provenance in `reference_origins` (user+chat scoped) via `recordReferenceOrigins`.
5. **Autopay**: `getAccount` selects the Autopay wallet only for requests that carry an authorized per-request `autopaySessionRef`.
6. **Execution**: no MCP tool can approve, sign, send or reject on the model's behalf; `execution.reject` is used only to void a ticket created after cancellation.

## 7. Error model

`ERROR_CATALOG` maps each code to category, retryable flag and default hint. Public payloads never include URLs or provider text; raw causes go to stderr only. Codes used: `INVALID_INPUT`, `INVALID_FUNCTION_SIGNATURE`, `ENCODING_FAILED`, `REFERENCE_NOT_FOUND`, `REFERENCE_LOOKUP_FAILED`, `REFERENCE_DATA_INVALID`, `RESULT_SAVE_FAILED`, `ASSET_NOT_FOUND`, `INSUFFICIENT_FUNDS`, `AUTOPAY_SESSION_INVALID`, `RATE_UNAVAILABLE`, `EXCHANGE_RATE_UPSTREAM_FAILED`, `UPSTREAM_RATE_LIMITED`, `CONTRACT_NOT_VERIFIED`, `FUNCTION_NOT_FOUND`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `TIMEOUT`, `TICKET_NOT_FOUND`, `SIMULATION_NOT_FOUND`, `RUN_NOT_SAVED`, `CANCELLED`, `INTERNAL_ERROR`. The reference-gate wrapper in the agent returns `{error:{code,message}}` (no category/hint) for its own failures.

## 8. Tests

| File | Verifies |
|---|---|
| [cancellation.test.ts](../../core/test/mcp/cancellation.test.ts) | Abort semantics for `defineTool` and every network tool, `tool_aborts` recording |
| [execution-tools.test.ts](../../core/test/mcp/execution-tools.test.ts) | `propose_transaction`/`execution_status`: host context wins, no approve/sign tools, ticket void on cancel |
| [sim-exec-tools.test.ts](../../core/test/mcp/sim-exec-tools.test.ts) | simulate/simulation_result/execution_transactions, host composition, identity fail-closed |
| [reference-calculator.test.ts](../../core/test/mcp/reference-calculator.test.ts) | Calculator parser, gate scoping, saved results, provenance |
| [to-base-units.test.ts](../../core/test/mcp/to-base-units.test.ts) | Exact conversion matrix (see [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md)) |
| [resolve.test.ts](../../core/test/mcp/resolve.test.ts) | Contact/ENS resolution, identity injection |
| [extract-firewall.test.ts](../../core/test/mcp/extract-firewall.test.ts) | `extract` firewall hook, logging |
| [core/test/unit/tools/](../../core/test/unit/tools/) | `swap-tokens.test.ts`, `token-registry.test.ts` |

Tests call handlers/`ToolDef.run` directly; only `check-mcp.ts` uses a real stdio transport.

## 9. Known issues / limitations / pending work

1. **`extract` is an SSRF and prompt-injection channel.** `assertUrlAllowed` is explicitly a placeholder that only allows `http(s)` ([extract/extract.ts:34-40](../../core/src/mcp/mcp_tools/extract/extract.ts)): the model chooses URLs and the server fetches them with a headless browser (loopback, link-local metadata and private ranges are not blocked; redirects and enqueued same-host links are not re-checked). The firewall result is discarded ([extract/extract.ts:176](../../core/src/mcp/mcp_tools/extract/extract.ts), [extract.ts:83-113](../../core/src/mcp/mcp_tools/extract.ts)): page text reaches the model (and provider) unsanitized and unmasked, regardless of verdict.
2. **Tool names and arguments are all model-authored.** Annotation tags in `build_smart_txn` are free-form ([call-annotations.ts:5](../../core/src/domain/call-annotations.ts)); policy trusts role assertions ([tagged-call.ts:17](../../core/src/policy/tagged-call.ts)); an omitted or mislabeled tag yields `not_evaluated` (not a pass).
3. **`read_chain` precision.** Balances/values are saved as `Number(value)` ([read_chain.ts:28](../../core/src/mcp/mcp_tools/read_chain.ts)); wei amounts above 2^53 (about 0.009 ETH) that are not exactly representable are rounded before being saved as references. Other `read_chain` operations return raw addresses/numbers that bypass reference masking unless already in the vault.
4. **Amounts logged on the MCP child's stderr** by `build_txn` and `build_smart_txn` ([build_txn.ts:89](../../core/src/mcp/mcp_tools/build_txn.ts), [build_smart_txn.ts:148](../../core/src/mcp/mcp_tools/build_smart_txn.ts)); the error log line also prints cause chains (`defineTool`), which can contain RPC/provider detail (server-side only).
5. **ENS names go to public RPCs.** `resolve` falls back to `1rpc.io` and `publicnode.com` ([resolve.ts:40-47](../../core/src/mcp/mcp_tools/resolve.ts)), disclosing resolved ENS names (not wallet contents) to third parties when no mainnet RPC is configured.
6. **Dev stand-ins in production wiring.** `lazyOrchestrator` uses a pass-through resolver and an allow-all access layer ([host_runtime.ts:447-448](../../core/src/mcp/host_runtime.ts)); the access layer (`checkStep`) performs no checks, only policy and simulation do.
7. **`usesDb` mismatch**: set for 10 tools; `execution_*`, `simulation_result` read the DB without it, so their aborts are logged not stored. Error-log requestId differs from the `reportAbort` requestId for the same call.
8. **Strict-schema illusion**: handlers use `.strict()` schemas, but the SDK rebuilds shapes as non-strict objects, so unexpected keys (e.g. identity fields) are stripped over real stdio rather than rejected; identity safety does not depend on it.
9. **Tool descriptions disagree with code in places.** The `reference_calculator` registry text says raw numbers are allowed, `README.md` in `mcp_tools/` and older docs said otherwise; `check-mcp.ts` is out of date (section 4.8); `mcp_tools/README.md` still describes the pre-move layout.
10. **Duplicate Etherscan key names** (`ABI_FETCH` vs `ETHERSCAN_API_KEY`) and per-tool duplicated helpers (`ethToWei`, `ADDRESS_REGEX`) persist.
11. **Swap/approval safety items** (no deadline, USDT-only reset, LLM-chosen slippage), conversion decimals trust and float-calculator imprecision are listed in [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md) section 9.
12. **Allowlist is the only tool-visibility control.** The MCP child registers all 17 tools for every client; visibility to the model depends on the agent-side filter and `turnTools` (which additionally removes `propose_transaction`/`execute_txn` in reviewed mode). A different client of the same child could call any tool with a valid `_meta` identity.
13. **Fallback identity**: when `MCP_HOST_*` are set in the child's environment (CLI/Inspector), calls without `_meta` act as that user; chat startup avoids this by clearing `mcp.env`, but nothing in the child prevents it.
