# Tool implementations (`core/src/tools`)

## 1. Purpose & scope

`core/src/tools` holds the framework-free business logic behind the agent's MCP tools: building native and contract-call transactions, a reference-only calculator, exchange rates from CoinGecko, ABI and Solidity source lookups from Etherscan, web/document extraction (crawlee + Playwright + Readability), read-only EVM chain reads (viem), and a session-scoped placeholder resolver. The code throws errors or returns values and does not register itself with MCP. The thin adapters in `core/src/mcp/mcp_tools/*` (documented in [mcp.md](mcp.md)) wrap it and turn it into MCP tools. Two subdirectories, `read_chain_tool/` and `resolve_tool/`, carry their own `package.json`/`tsconfig.json`. Core does not install or build them as packages: it imports their `.ts` sources by relative path. Three top-level files (`build_txn.ts`, `build_smart_txn.ts`, `get_sol_code.ts`) are stale copies that nothing imports. Their live versions sit in `core/src/mcp/mcp_tools/`.

| File | Lines | Role |
|---|---|---|
| [README.md](../../core/src/tools/README.md) | 13 | Module readme (partly stale) |
| [.env.example](../../core/src/tools/.env.example) | 3 | `FIAT_FETCH=`, `ABI_FETCH=` |
| [build_txn.ts](../../core/src/tools/build_txn.ts) | 96 | **Unused** stub: native ETH transfer builder |
| [build_smart_txn.ts](../../core/src/tools/build_smart_txn.ts) | 158 | **Unused** stub: contract-call calldata builder |
| [calculator_relational.ts](../../core/src/tools/calculator_relational.ts) | 391 | Reference-only arithmetic/relational expression evaluator |
| [contract_reference.ts](../../core/src/tools/contract_reference.ts) | 13 | `contract_references` name → address lookup (app DB) |
| [fiat_exchange_rate.ts](../../core/src/tools/fiat_exchange_rate.ts) | 193 | CoinGecko exchange rates (fiat/crypto/token) |
| [get_abi_fetch_standalone.ts](../../core/src/tools/get_abi_fetch_standalone.ts) | 273 | Etherscan ABI fetch, EIP-1967 proxy resolution, read/write filter |
| [get_sol_code.ts](../../core/src/tools/get_sol_code.ts) | 188 | **Unused** stub: Etherscan Solidity source / function extractor |
| [extract/extract.ts](../../core/src/tools/extract/extract.ts) | 168 | Web extraction entry point: validation, direct fetch, Playwright crawl |
| [extract/direct.ts](../../core/src/tools/extract/direct.ts) | 112 | Plain-HTTP fetch, Google Docs/Sheets/Slides export rewriting |
| [extract/routes.ts](../../core/src/tools/extract/routes.ts) | 55 | crawlee router, `ExtractedPage` type, truncation |
| [extract/clean.ts](../../core/src/tools/extract/clean.ts) | 75 | In-browser Readability/boilerplate stripping, text tidy-up |
| [extract/run_execute_url.ts](../../core/src/tools/extract/run_execute_url.ts) | 17 | Manual dev script |
| [read_chain_tool/package.json](../../core/src/tools/read_chain_tool/package.json) | 1 | Nested package metadata (`"name":"e2"`) |
| [read_chain_tool/tsconfig.json](../../core/src/tools/read_chain_tool/tsconfig.json) | 21 | Nested tsconfig (Bundler resolution, path aliases) |
| [read_chain_tool/.env.example](../../core/src/tools/read_chain_tool/.env.example) | 3 | `SEPOLIA_RPC_URL`, `TEST_TX_HASH` |
| [read_chain_tool/.gitignore](../../core/src/tools/read_chain_tool/.gitignore) | 17 | node_modules, .env, build output |
| [read_chain_tool/README.md](../../core/src/tools/read_chain_tool/README.md) | 1253 | Long-form reader docs (skimmed; partly stale) |
| [read_chain_tool/src/clients/viem-client.ts](../../core/src/tools/read_chain_tool/src/clients/viem-client.ts) | 60 | Per-chain cached viem `PublicClient`, RPC URL discovery |
| [read_chain_tool/src/errors.ts](../../core/src/tools/read_chain_tool/src/errors.ts) | 196 | `ReadChainError`, reason → shared code catalog, viem error classifier |
| [read_chain_tool/src/mcp/read-chain-tool.ts](../../core/src/tools/read_chain_tool/src/mcp/read-chain-tool.ts) | 182 | `read_chain` tool: flat schema, operation router |
| [read_chain_tool/src/readers/common.ts](../../core/src/tools/read_chain_tool/src/readers/common.ts) | 67 | Shared zod primitives, `resolveBlock`, success/failure envelopes |
| [read_chain_tool/src/readers/contract-read.ts](../../core/src/tools/read_chain_tool/src/readers/contract-read.ts) | 109 | view/pure call or bytecode |
| [read_chain_tool/src/readers/account-read.ts](../../core/src/tools/read_chain_tool/src/readers/account-read.ts) | 47 | balance / nonce / code / EIP-7702 classification |
| [read_chain_tool/src/readers/transaction-read.ts](../../core/src/tools/read_chain_tool/src/readers/transaction-read.ts) | 56 | tx + receipt + confirmations |
| [read_chain_tool/src/readers/block-read.ts](../../core/src/tools/read_chain_tool/src/readers/block-read.ts) | 34 | block header |
| [read_chain_tool/src/readers/event-logs.ts](../../core/src/tools/read_chain_tool/src/readers/event-logs.ts) | 42 | `eth_getLogs` |
| [read_chain_tool/src/readers/storage-read.ts](../../core/src/tools/read_chain_tool/src/readers/storage-read.ts) | 77 | raw slot, mapping slot, `eth_getProof` |
| [read_chain_tool/src/tests/errors.test.ts](../../core/src/tools/read_chain_tool/src/tests/errors.test.ts) | 79 | Offline error-classification test |
| [read_chain_tool/src/tests/read-chain-tool.test.ts](../../core/src/tools/read_chain_tool/src/tests/read-chain-tool.test.ts) | 108 | Offline in-memory MCP end-to-end test |
| [read_chain_tool/src/tests/read-chain-tool.smoke.ts](../../core/src/tools/read_chain_tool/src/tests/read-chain-tool.smoke.ts) | 18 | Live Sepolia smoke via tool |
| [read_chain_tool/src/tests/*-read.smoke.ts, event-logs.smoke.ts](../../core/src/tools/read_chain_tool/src/tests/) | 8–17 each | Live Sepolia smoke per reader (6 files) |
| [resolve_tool/package.json](../../core/src/tools/resolve_tool/package.json) | 37 | `@e2/session-resolve-tool` v3.0.0 |
| [resolve_tool/tsconfig.json](../../core/src/tools/resolve_tool/tsconfig.json), [tsconfig.build.json](../../core/src/tools/resolve_tool/tsconfig.build.json) | 15 / 13 | NodeNext typecheck / emit to `dist` |
| [resolve_tool/.gitignore](../../core/src/tools/resolve_tool/.gitignore) | 10 | node_modules, dist, `*.db`, Python artefacts |
| [resolve_tool/README.md](../../core/src/tools/resolve_tool/README.md) | 80 | Package readme |
| [resolve_tool/docs/architecture.md](../../core/src/tools/resolve_tool/docs/architecture.md), [database.md](../../core/src/tools/resolve_tool/docs/database.md), [testing.md](../../core/src/tools/resolve_tool/docs/testing.md) | 30 / 23 / 13 | Package docs |
| [resolve_tool/src/types.ts](../../core/src/tools/resolve_tool/src/types.ts) | 83 | `Source`, `Category`, `PLACEHOLDER_PREFIX`, record/response types |
| [resolve_tool/src/errors.ts](../../core/src/tools/resolve_tool/src/errors.ts) | 9 | `ResolveError(code)` |
| [resolve_tool/src/store.ts](../../core/src/tools/resolve_tool/src/store.ts) | 29 | `ResolveStore` persistence interface |
| [resolve_tool/src/sqlite-store.ts](../../core/src/tools/resolve_tool/src/sqlite-store.ts) | 340 | `node:sqlite` reference store (`resolve_entries`) |
| [resolve_tool/src/providers.ts](../../core/src/tools/resolve_tool/src/providers.ts) | 157 | Phonebook / wallet-name / ENS providers |
| [resolve_tool/src/resolve-tool.ts](../../core/src/tools/resolve_tool/src/resolve-tool.ts) | 272 | `ResolveTool` class, validation, resolve algorithm |
| [resolve_tool/src/index.ts](../../core/src/tools/resolve_tool/src/index.ts) | 42 | Barrel exports |
| [resolve_tool/tests/resolve-tool.test.ts](../../core/src/tools/resolve_tool/tests/resolve-tool.test.ts) | 194 | `ResolveTool` behaviour tests |
| [resolve_tool/tests/store-providers.test.ts](../../core/src/tools/resolve_tool/tests/store-providers.test.ts) | 186 | Store and provider tests (includes live ENS) |

## 2. Architecture

```
                         core/src/mcp/mcp_tools/*  (adapters, see mcp.md)
   ┌───────────────┬──────────────┬─────────────┬──────────────┬──────────────┬───────────────┐
   │ build_txn     │ reference_   │ fiat_fetch  │ get_abi      │ extract      │ read_chain    │ resolve
   │ build_smart_  │ calculator   │             │              │              │ (re-export)   │ (types only)
   │ get_sol_code  │              │             │              │              │               │
   ▼ (own logic)   ▼              ▼             ▼              ▼              ▼               ▼
 contract_      calculator_    fiat_exchange_ get_abi_fetch_ extract/       read_chain_tool/ resolve_tool/
 reference.ts   relational.ts  rate.ts        standalone.ts  extract.ts     src/mcp/         src/types.ts
   │              │ lex→collect   │              │              │  │          read-chain-tool  (ResolveTool,
   │              │ →fetch refs   │              │              │  │            │              SQLiteResolveStore,
   ▼              │ →tokenize     ▼              ▼              │  ▼            ▼              providers: NOT
 db/index.js      │ →evaluate  api.coingecko  api.etherscan.io │ direct.ts   readers/*.ts     wired into core)
 contract_        │ →save      .com/api/v3    /v2/api          │ (fetch,      │ common.ts
 references       ▼                                            │  Google      ▼
              DatabaseClient (injected by                      │  export)  clients/viem-client.ts
              reference_calculator: reference                  ▼             │  (cache per chainId)
              gate + calculator_references)              crawlee PlaywrightCrawler   ▼
                                                          routes.ts → clean.ts    RPC_URL_<id> via viem http
                                                          (Readability in page)

 Stale, unimported copies: build_txn.ts, build_smart_txn.ts, get_sol_code.ts (top level)
```

Data flow for the extraction pipeline:

```
urls ─► validate (≤5, max_pages 1..10, http/https) ─► for each: fetchDirect
          ├─ text/json/csv/xml or Google export ─► ExtractedPage (direct)
          ├─ HTML / bot-block / network error   ─► browserUrls
          └─ unsupported / Google sign-in       ─► failures
        browserUrls ─► PlaywrightCrawler(maxRequestsPerCrawl = maxPages - direct pages,
                       same-hostname link following, 60 s global teardown)
                       └─ router: JSON response → web2_api page; else extractMainText(page)
        ─► pages.slice(0, maxPages)  (or TIMEOUT / UPSTREAM_ERROR if empty)
```

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | Defined in | Used by |
|---|---|---|
| `getContractAddress` | contract_reference.ts | `mcp/mcp_tools/build_txn.ts`, `build_smart_txn.ts`, `get_sol_code.ts` |
| `processReferenceExpression`, `isFirewallPlaceholder`, `DatabaseClient` | calculator_relational.ts | `mcp/mcp_tools/reference_calculator.ts`; `core/test/mcp/reference-calculator.test.ts` (also `collectReferences`) |
| `fetchExchangeRate` | fiat_exchange_rate.ts | `mcp/mcp_tools/fiat_fetch.ts` |
| `extractContractAbi` | get_abi_fetch_standalone.ts | `mcp/mcp_tools/get_abi.ts` |
| `extractContent` | extract/extract.ts | `mcp/mcp_tools/extract.ts`; `core/test/mcp/cancellation.test.ts` |
| `READ_CHAIN_DESCRIPTION`, `ReadChainSchema`, `readChain` | read_chain_tool/src/mcp/read-chain-tool.ts | re-exported verbatim by `mcp/mcp_tools/read_chain.ts` → `mcp/registry.ts` |
| `Category`, `PLACEHOLDER_PREFIX`, `ResolveArguments`, `ResolveContext`, `ResolveResponse` (types) | resolve_tool/src/types.ts | `mcp/mcp_tools/resolve.ts`, `chat/reference-gate.ts`, `chat/vault-resolver.ts` (type), `core/test/mcp/resolve.test.ts` |

`build_txn.ts`, `build_smart_txn.ts`, `get_sol_code.ts`, `extract/run_execute_url.ts` and all of `resolve_tool/src/{resolve-tool,sqlite-store,providers,store,errors,index}.ts` have no importers in `core/src`, `core/scripts` or `core/test`.

### 3b. Imports from other modules

| Import | From | Used by |
|---|---|---|
| `queryOne` | `core/src/db/index.js` | contract_reference.ts |
| `ToolError`, `cancelled`, `withTimeout`, `throwIfAborted`, `abortable`, `ErrorCode`, `ErrorDetail`, `ToolErrorPayload`, `ERROR_CATALOG` | `core/src/mcp/utils/errors.js` | calculator, fiat, get_abi, extract.ts, read_chain errors.ts / read-chain-tool.ts, errors.test.ts |
| `defineTool`, `ToolContext`, `ToolDef` | `core/src/mcp/define_tool.js` | read-chain-tool.ts |
| `PLACEHOLDER_PREFIX` (vault) | `core/src/repositories/vault/vault.constants.js` | calculator_relational.ts (`.number` = `"Placeholder_Number"`) |
| `getConfig().tools.httpTimeoutMs` | `core/src/config/env.js` (`HTTP_TIMEOUT_MS`, default 10000) | fiat, get_abi |

Third-party packages: `zod`, `viem` (+ `viem/chains`, `viem/ens`), `crawlee`, `playwright` (type), `@mozilla/readability`, `dotenv`, `node:sqlite`, `@modelcontextprotocol/sdk` (tests only). They resolve from `core/node_modules`. Neither nested package has a `node_modules` directory checked out.

## 4. Per-file reference

### 4.1 `build_txn.ts` (unused stub)

Purpose: validate a native-ETH transfer request and return a JSON transaction object. The live copy is `mcp/mcp_tools/build_txn.ts`. It resolves references via `getContractAddress`, throws `ToolError`, and returns an object instead of a string.

- `BuildTxnSchema` (zod): `to: string` (trimmed, min 1); `value: string` matching `^\d+(\.\d{1,18})?$`.
- `type BuildTxnInput`; `interface TxnObject { to: string; value: string /* hex wei */ }`.
- `class BuildTxnError extends Error`: the message is meant to be shown to the model.
- `ethToWei(eth: string): bigint` (internal): splits on `.` and right-pads the fraction to 18 digits. Uses only BigInt arithmetic.
- `resolveReference(reference): Promise<string|null>` (internal): **always returns `null`**. The SQL is commented out and the local `key` is unused.
- `buildTxn(input): Promise<string>`:
  - zod failure → `BuildTxnError("Error: <issues joined by ;>")`.
  - `to` matching `^0x[a-fA-F0-9]{40}$` is used as-is. Anything else goes to `resolveReference`, which always returns null here, so the result is "neither a valid 0x address nor a reference mapped…".
  - Other errors: DB exception → lookup-failed message; mapped value not an address → data-problem message; wei == 0 → `"Error: value must be greater than 0."`.
  - Returns `JSON.stringify({to, value:"0x…"}, null, 2)`.
- Side effects: none.

### 4.2 `build_smart_txn.ts` (unused stub)

Purpose: encode a contract call with viem. The live copy is `mcp/mcp_tools/build_smart_txn.ts`.

- `BuildSmartTxnSchema`: `to` (trimmed, min 1); `value` (same decimal regex, `.nullable()`); `function_name` (min 1); `input_types: string[]`; `output_types: string[] | null`; `parameters: string[]`.
- `interface SmartTxnObject { to; data; value }`; `class BuildSmartTxnError extends Error`.
- `ethToWei` and `resolveReference` are identical to 4.1, including the always-`null` stub.
- `coerce(type, raw): unknown` (internal):
  - Types ending in `]`: `JSON.parse(raw)`, which must be an array, then each element is coerced recursively with the inner type.
  - `uint*`/`int*` → `BigInt(raw)`.
  - `bool` accepts only `"true"`/`"false"`. Anything else throws.
  - Every other type is returned as a string.
- `buildSmartTxn(input): Promise<string>`, in this order:
  1. Validate input.
  2. Resolve the address (same messages as 4.1).
  3. `input_types.length !== parameters.length` → error.
  4. Build the signature `function name(types) [returns (outs)]` and run `parseAbi`. Failure → "invalid function signature".
  5. Coerce the arguments and call `encodeFunctionData`. Failure → "failed to encode arguments".
  6. `value` null → `0n`. A zero value is allowed here.
  7. Return pretty JSON `{to, data, value}`.

### 4.3 `calculator_relational.ts`

Purpose: evaluate arithmetic and relational expressions whose operands are **references only**. Raw numeric literals are rejected, so the model can never type a number in. Evaluation is a hand-written recursive-descent parser; there is no `eval`/`Function`. Storage is abstracted behind an injected `DatabaseClient`.

**Types**
- `interface DatabaseClient { fetch(ref: string): Promise<number>; save(value: number): Promise<string> }`. Implementations may throw `ToolError`, which is passed through unchanged.
- `interface CalculationResult { reference: string; expression: string }`.
- `type Token` = `NUMBER{value}` | `OP{+ - * / ^}` | `REL{> >= < <= == !=}` | `LPAREN` | `RPAREN`. Internal `LexToken` = `Token | REF{name}`.

**Constants**
- `NUMBER_PREFIX = PLACEHOLDER_PREFIX.number` (vault constant, `"Placeholder_Number"`).
- `PLACEHOLDER` = `^<Placeholder_Number[1-9][0-9]*>`; `PLACEHOLDER_EXACT` is the same pattern anchored at both ends.
- `PLACEHOLDER_LIKE` = `/^<\s*(?:placeholder_\s*)?number/i`, which catches malformed placeholder variants.
- `IDENTIFIER` = `^[a-zA-Z_][a-zA-Z0-9_]*`.

**Grammar** (lexer then parser)

```
Lexer (left to right, whitespace skipped):
  "("  ")"
  "<" followed by <Placeholder_NumberN>      → REF(placeholder)      [tried before '<' operator]
  "<" followed by PLACEHOLDER_LIKE text      → INVALID_INPUT "malformed placeholder"
  ">=" "<=" "==" "!="  then  ">" "<"         → REL
  "+" "-" "*" "/" "^"                        → OP
  [0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?        → INVALID_INPUT "raw number … not allowed"
  [a-zA-Z_][a-zA-Z0-9_]*                     → INVALID_INPUT ('is not a reference'; e.g. old calc_51cf8ee3f4281260 names)
  anything else                              → INVALID_INPUT "unsupported character"

Parser:
  Expr           → Relational
  Relational     → Additive ( REL Additive )?        -- result 1 or 0; a 2nd REL at same level → error
  Additive       → Multiplicative ( ('+'|'-') Multiplicative )*     -- left-assoc
  Multiplicative → Exponentiation ( ('*'|'/') Exponentiation )*     -- left-assoc; '/' by 0 → error
  Exponentiation → ('+'|'-')? PowerBase              -- one unary sign; binds looser than '^' (-a^b = -(a^b))
  PowerBase      → Primary ( '^' PowerBase )?        -- right-assoc, Math.pow
  Primary        → NUMBER | '(' Expr ')'             -- '()' rejected; missing ')' rejected
```

Operator precedence, lowest to highest: relational, then `+ -`, then `* /`, then unary `+ -`, then `^`.

**Reference semantics**
- `<Placeholder_NumberN>` is the only reference form: a firewall number from the user's message or a result of an earlier call (both named from one vault counter). Bare identifiers are rejected with INVALID_INPUT before any lookup (see §6).
- References are de-duplicated in first-appearance order, and each is fetched exactly once.
- A placeholder is matched on its exact form only: exact case, no inner spaces, index starting at 1. A real less-than is never followed directly by `Placeholder_NumberN>`, so `a < b` still lexes as an operator.

**Precision rules**
- Numbers are JS IEEE-754 doubles throughout.
- `==`/`!=` use `===`/`!==` with no epsilon.
- Relational results are `1`/`0` and can be used in further arithmetic when parenthesised.
- Each fetched value must be `typeof number`, not NaN, and finite. The final result must be finite: overflow, or NaN from e.g. `Math.pow(negative, fraction)`, is reported as `INVALID_INPUT` "not a finite number (overflow)".
- The calculator itself does no rounding.

**Functions**

| Function | Signature | Behaviour / errors |
|---|---|---|
| `badExpression` (internal) | `(issue, hint?) → ToolError` | `INVALID_INPUT`, message `Invalid expression: <issue>.`, `details:[{field:"expression",issue}]` |
| `isFirewallPlaceholder` | `(ref: string) → boolean` | `PLACEHOLDER_EXACT.test` |
| `lex` (internal) | `(expr) → LexToken[]` | Grammar above; throws `INVALID_INPUT` variants |
| `collectReferences` | `(expr) → string[]` | Unique REF names in order; propagates lexer errors |
| `tokenizeExpression` | `(expr, refValues: Map<string,number>) → Token[]` | Replaces each REF with NUMBER. Missing value → `REFERENCE_NOT_FOUND` |
| `evaluateTokens` | `(tokens) → number` | Parser above. Errors: empty expression; chained comparison; division by zero; empty parens; missing `)`; unexpected token; trailing token at position N. Internal `consume()` throws a plain `Error("Unexpected end of expression")` (guarded by peeks) |
| `processReferenceExpression` | `(expression, db) → Promise<CalculationResult>` | See steps below |

`processReferenceExpression` steps:
1. Blank expression → `INVALID_INPUT`.
2. `collectReferences` runs, so lexer errors are raised before any DB access.
3. `Promise.all(db.fetch)` over the references. A `ToolError` from `fetch` is passed through; any other error becomes `REFERENCE_LOOKUP_FAILED` (the original error kept as `cause`). A non-number value → `REFERENCE_DATA_INVALID`; NaN or non-finite → `REFERENCE_DATA_INVALID`.
4. Tokenize and evaluate.
5. Non-finite result → `INVALID_INPUT` with a hint.
6. `db.save(result)`. A non-`ToolError` failure → `RESULT_SAVE_FAILED`.
7. Return `{reference, expression}`. The numeric result itself is never returned.

### 4.4 `contract_reference.ts`

- `getContractAddress(reference: string): string | null`. Synchronous. Runs `SELECT address FROM contract_references WHERE name = ?` with `reference.trim().toLowerCase()`.
- DB errors are not caught; the comment says callers map them to `REFERENCE_LOOKUP_FAILED`.
- Table (migration v1, `core/src/db/migrations/index.ts`): `contract_references(name TEXT PK, address TEXT NOT NULL, created_at INTEGER NOT NULL)`.

### 4.5 `fiat_exchange_rate.ts`

Purpose: return the live exchange rate between two assets via CoinGecko, as a formatted text block.

**Constants**
- `COINGECKO_MAP`: 26 symbol→id entries: BTC, ETH, SOL, BNB, XRP, ADA, DOGE, AVAX→`avalanche-2`, LINK, MATIC→`matic-network`, POL→`polygon-ecosystem-token`, UNI, AAVE, DAI, USDC→`usd-coin`, USDT→`tether`, WBTC, WETH, ARB, OP, SHIB, PEPE, NEAR, SUI, APT, LDO→`lido-dao`.
- `FIAT_CURRENCIES`: USD EUR GBP INR JPY CAD AUD CHF CNY SGD AED KRW BRL HKD NZD SEK NOK TRY ZAR.
- `timeoutMs()` reads `getConfig().tools.httpTimeoutMs` on every call.

**Functions**

| Function | Signature | Notes |
|---|---|---|
| `getJson` (internal) | `(url, headers, signal?) → Promise<any>` | `fetch` with `withTimeout(signal, timeoutMs())`. Network failure: aborted → `CANCELLED`; `TimeoutError` → `TIMEOUT`; else `EXCHANGE_RATE_UPSTREAM_FAILED`. HTTP 429 → `UPSTREAM_RATE_LIMITED`; 401/403 → `INTERNAL_ERROR` "rejected our credentials"; other non-OK → `EXCHANGE_RATE_UPSTREAM_FAILED`. Bad JSON → `EXCHANGE_RATE_UPSTREAM_FAILED`. URLs are never put in messages |
| `resolveCoinId` | `(symbol, apiKey, signal?) → Promise<string\|null>` | Map hit returns immediately. Otherwise `GET https://api.coingecko.com/api/v3/search?query=<symbol>` with header `x-cg-demo-api-key` (always the demo header). Returns the exact case-insensitive symbol match, else `coins[0].id`, else `null` |
| `fmt` | `(mode, base, target, rate, note?) → string` | Multi-line block: `LIVE EXCHANGE RATE (<mode>)`, Mode, Base, Target, optional Info, `Conversion: 1 BASE -> TARGET`, `Exchange Rate: rate.toFixed(8)`, `Raw Float: rate` |
| `unknownAsset` / `rateUnavailable` (internal) | → `ToolError` | `ASSET_NOT_FOUND` (with `details.field` baseAsset/targetAsset) / `RATE_UNAVAILABLE` |
| `fetchExchangeRate` | `(baseAsset, targetAsset, apiKeyOverride?, signal?) → Promise<string>` | See below |

`fetchExchangeRate` behaviour:
- Blank or non-string args → `INVALID_INPUT` listing both fields.
- The key is `apiKeyOverride ?? process.env.FIAT_FETCH`. Missing → `INTERNAL_ERROR` "not configured".
- Symbols are upper-cased.
- A key starting with `CG-` is a demo key: header `x-cg-demo-api-key` plus the query param `x_cg_demo_api_key`. Any other key uses header `x-cg-pro-api-key`, but still the `api.coingecko.com` host.
- Headers also include `User-Agent: Mozilla/5.0`.

| Case | Endpoint | Rate |
|---|---|---|
| fiat→fiat | `GET /api/v3/exchange_rates` | `rates[target].value / rates[base].value` |
| fiat→token | `GET /api/v3/simple/price?ids=<id>&vs_currencies=<base>&precision=full` | `1 / price`; note `1 TARGET = price.toFixed(2) BASE` |
| token→fiat | same, `vs_currencies=<target>` | `price` |
| token→token | `simple/price?ids=<b>,<t>&vs_currencies=usd&precision=full` | `baseUsd / targetUsd`; note with both USD prices and the inverse |

A zero or missing price (falsy `parseFloat`) → `RATE_UNAVAILABLE`. There is no caching.

### 4.6 `get_abi_fetch_standalone.ts`

Purpose: fetch a verified ABI from Etherscan v2 (multichain), optionally following an EIP-1967 proxy to its implementation, and return the functions filtered to read-only or state-changing.

**Types**
- `FunctionParam { name; type; internalType; components? }`.
- `NativeStateMutability = view|pure|nonpayable|payable`; `AccessType = read|write`; `Tag = 0|1`.
- `ParsedFunction { name; type:"function"; stateMutability; access_type; description; inputs; outputs }`.
- `ExtractAbiOptions { apiKey?; chainId?; resolveProxy?; signal? }`.

**Constants**
- `ETHERSCAN_URL = https://api.etherscan.io/v2/api`.
- `EIP_1967_SLOT = 0x3608…2bbc`.
- `ZERO_ADDRESS`, `ADDRESS_REGEX`.
- Timeout comes from `HTTP_TIMEOUT_MS`.

| Function | Signature | Behaviour |
|---|---|---|
| `normalizeNativeStateMutability` | `(item) → NativeStateMutability` | Uses `stateMutability` if valid. Otherwise legacy `constant:true` → view, `payable:true` → payable, else nonpayable |
| `getAccessType` | `(m) → AccessType` | view/pure → read; otherwise write |
| `formatParam` | `(p) → FunctionParam` | Defaults to `""`. `internalType` falls back to `type`. Recurses into `components` |
| `generateFunctionDescription` | `(name, mutability, access, inputs, outputs) → string` | Read: `Read-only (<m>) function that queries 'sig' [and returns (…)].` Write: `State-changing ([payable ]write) transaction that invokes 'sig'.` |
| `resolveTag` | `(tag: unknown) → AccessType` | `1`/`"1"` → read; `0`/`"0"` → write; else `INVALID_INPUT` (field `tag`) |
| `resolveProxy` | `(address, apiKey, chainId=1, signal?) → Promise<string>` | `GET ETHERSCAN_URL?chainid&module=proxy&action=eth_getStorageAt&address&position=EIP_1967_SLOT&tag=latest&apikey`. If `result` is a string of ≥42 chars, the last 40 hex chars give the implementation, returned unless it is the zero address. Every other failure falls back to `address`; it never throws except `CANCELLED` via `throwIfAborted` |
| `parseAndFilterAbi` | `(rawAbi: any[], tag) → ParsedFunction[]` | Non-array → `INTERNAL_ERROR`. Keeps `type==="function"` items whose access type matches the tag |
| `extractContractAbi` | `(contract_address, tag, options={}) → Promise<ParsedFunction[]>` | See below |

`extractContractAbi` behaviour:
1. Validate before any network call: tag; address must be a string matching the regex after trim; `chainId` (default 1) must be a positive integer. Each failure → `INVALID_INPUT`.
2. The key is `options.apiKey || process.env.ABI_FETCH`. Missing → `INTERNAL_ERROR`.
3. Unless `resolveProxy === false`, resolve the proxy.
4. `GET ETHERSCAN_URL?chainid&module=contract&action=getabi&address&apikey`.
5. Fetch errors: aborted → `CANCELLED`; timeout → `TIMEOUT`; else `UPSTREAM_ERROR`. HTTP 429 → `RATE_LIMITED`; non-OK → `UPSTREAM_ERROR`; non-JSON → `UPSTREAM_ERROR`.
6. If `status !== "1"`, match the reason: `/not verified/` → `CONTRACT_NOT_VERIFIED`; `/rate limit/` → `RATE_LIMITED`; `/api key/` → `INTERNAL_ERROR`; else `UPSTREAM_ERROR` (reason included).
7. Parse `result` (JSON string or array). Failure or non-array → `UPSTREAM_ERROR`.
8. Return `parseAndFilterAbi`.

### 4.7 `get_sol_code.ts` (unused stub)

Purpose: fetch verified Solidity source and optionally extract one function, including all its overloads. The live copy (`mcp/mcp_tools/get_sol_code.ts`, 311 lines) also accepts reference names, uses `ToolError`, `HTTP_TIMEOUT_MS` and the abort signal.

- `GetSolCodeSchema`: `contract_address` (trimmed 0x40-hex); `function_name` (Solidity identifier `[A-Za-z_$][A-Za-z0-9_$]*`, nullish); `chain_id` (positive int, optional, default 1).
- `class GetSolCodeError extends Error`.
- `maskNonCode(src)` (internal): replaces `//` and `/* */` comments and `'`/`"` string literals with spaces of equal length, so positions keep matching the original.
- `extractFunctions(source, name)` (internal):
  - Regex `\bfunction\s+NAME\s*\(` runs on the masked text.
  - It skips the balanced parameter list. A `;` before `{` means a body-less declaration, which is included.
  - Otherwise it brace-matches to the closing `}` and returns the original-text slices.
- `parseSources(raw)` (internal): accepts plain source (→ `{"Contract.sol": raw}`), JSON, or `{{…}}`-wrapped JSON (standard-json `sources`). Throws if no `content` strings are found.
- `getSolCode(input): Promise<string>`:
  - Reads `process.env.ETHERSCAN_API_KEY`. Missing → error.
  - `GET …/v2/api?chainid&module=contract&action=getsourcecode&address&apikey` with a fixed 10 s `AbortSignal.timeout`.
  - Errors: timeout, network, HTTP, non-JSON, `status!=="1"`, empty `SourceCode` (not verified), parse failure, function not found. All are thrown as `GetSolCodeError`.
  - Output: each file prefixed `// ===== path =====`, files joined by blank lines.

### 4.8 `extract/extract.ts`

**Constants**

| Name | Value |
|---|---|
| `DEFAULT_MAX_PAGES` | 3 |
| `MAX_PAGES_CAP` | 10 |
| `MAX_START_URLS` | 5 |
| `MAX_CHARS_PER_PAGE` | 10 000 |
| `NAVIGATION_TIMEOUT_SECS` | 20 |
| `REQUEST_TIMEOUT_SECS` | 30 |
| `TOTAL_TIMEOUT_MS` | 60 000 |

- `interface ExtractOptions { maxPages?; signal? }`; re-exports `type ExtractedPage`.
- `assertUrlAllowed(url: URL, field): Promise<void>`: labelled a **placeholder** URL firewall. It only rejects non-`http:`/`https:` with `INVALID_INPUT`, and has no private-IP or metadata checks.
- `extractContent(startUrls: string[], options={}): Promise<ExtractedPage[]>`, in order:
  1. Validate: the array is non-empty and ≤5; `maxPages` is an integer from 1 to 10; each URL parses (`new URL(trim)`) and passes `assertUrlAllowed`. Errors are `INVALID_INPUT` with `details.field` such as `urls.N`.
  2. `throwIfAborted`, then `log.setLevel(LogLevel.OFF)` (crawlee logging would corrupt MCP stdio).
  3. Call `fetchDirect` for each URL **sequentially**. Results are sorted into pages, `browserUrls` and failures.
  4. If there are `browserUrls` and the budget (`maxPages − pages.length`) is above 0, build a `PlaywrightCrawler` with:
     - `createRouter(pages, 10000)` as the request handler; a `failedRequestHandler` that records failures;
     - `maxRequestsPerCrawl = budget`, `maxRequestRetries: 1`, 20 s navigation and 30 s handler timeouts, headless;
     - a pre-navigation hook setting `waitUntil = "domcontentloaded"`;
     - `new Configuration({ persistStorage: false })`: in-memory storage, fresh per call.
     A 60 s timer and the abort signal both call `crawler.teardown()`.
  5. Crawler errors: aborted → `CANCELLED`; a message matching `executable doesn't exist|playwright install` → `INTERNAL_ERROR` "not configured"; otherwise `UPSTREAM_ERROR`.
  6. `throwIfAborted` runs again (`run()` resolves after teardown, and partial results are discarded).
  7. No pages: timed out → `TIMEOUT`; else `UPSTREAM_ERROR` with `details` = failures and `cause` = joined reasons.
  8. Return `pages.slice(0, maxPages)`.
- Side effects: launches Chromium through Playwright; outbound HTTP.

### 4.9 `extract/direct.ts`

- Constants: `FETCH_TIMEOUT_MS = 60 000`; a desktop Chrome 124 `USER_AGENT`.
- `TEXT_TYPES` = `text/*` except html; `application/json|xml|csv|*+json|*+xml`; `application/javascript`.
- `type DirectResult = {kind:"page",page} | {kind:"browser"} | {kind:"failed",issue,reason}`.
- `googleExportUrl(url: URL): string | null`: only for host `docs.google.com` with path `/(document|spreadsheets|presentation)/d/<id>`. Rewrites:
  - document → `…/export?format=txt`
  - presentation → `…/export/txt`
  - spreadsheets → `…/export?format=csv[&gid=N]` (gid taken from the query or `#gid=`)
- `fetchDirect(rawUrl, maxChars, signal?): Promise<DirectResult>`:
  - Fetches the export URL or the original, with `redirect: follow`, `accept: */*`, and `AbortSignal.any([signal, 60s])`.
  - Network error: rethrown if aborted. Non-Google → `browser`; Google → `failed`.
  - Google request that redirected to `accounts.google.com`, or got 401/403 → `failed` "not publicly shared".
  - Non-OK: non-Google 401/403/429/503 → `browser`; otherwise `failed` "HTTP N".
  - Non-Google with empty or html content type → `browser`.
  - Google export or a text type → read the text. JSON is pretty-printed and gets `sourceType` `web2_api`; otherwise `document` (Google) or `file`. The BOM is stripped and the text trimmed. The title comes from `Content-Disposition` for Google exports (`.txt`/`.csv` stripped), else the URL.
  - Any other content type → `failed` "unsupported".
  - Response bodies are cancelled on every non-read path.
- Internal: `titleFromDisposition(header)` (handles `filename*=UTF-8''` and `filename="…"`); `errMsg(e)` (adds `cause.message`).

### 4.10 `extract/routes.ts`

- `interface ExtractedPage { url; sourceType: "web2_api"|"webpage"|"document"|"file"; title; content; truncated }`.
- `toPage(url, sourceType, title, text, maxChars) → ExtractedPage`: truncates to `maxChars` and sets `truncated`.
- `createRouter(pages, maxChars)`: a crawlee `createPlaywrightRouter` with a default handler:
  - `application/json` response → pretty JSON, falling back to raw text, recorded as a `web2_api` page with no link following.
  - Otherwise: `waitForLoadState("networkidle", 5s)` (best effort), then `page.title()` and `extractMainText(page)` → a `webpage` page, then `enqueueLinks({strategy:"same-hostname", exclude:["**/*.pdf"]})`.

### 4.11 `extract/clean.ts`

- At **module load** it reads `@mozilla/readability/Readability.js` from disk (`createRequire` + `readFileSync`) and inlines it into `BROWSER_SCRIPT`. Inlining avoids a `<script>` tag that the page's CSP could block.
- Constants: `MIN_CHARS = 200`, `MIN_RATIO = 0.1`, `MIN_ARTICLE_CHARS = 500`, `MIN_DEDUPE_LEN = 20`.
- `JUNK` selector: nav, header, footer, aside, form, script, style, noscript, iframe, svg, template, ARIA landmark roles, `aria-hidden`, cookie banner, `.modal`. `MAIN` selector: `main, article, [role=main], #content, .content`.
- `BROWSER_SCRIPT`, run in the page:
  - Readability runs on a cloned document. If the article text is ≥500 chars, its HTML is converted to text, with newlines inserted after block elements.
  - Otherwise the clone has its `JUNK` elements removed, and the text comes from `MAIN` or `body`.
  - Returns `""` on error.
- `tidyText(text): string`:
  - Per line, collapses spaces, tabs and NBSP, then trims.
  - Collapses runs of blank lines into one.
  - Drops bare stat lines matching `^[+\-−]?\d[\d.,]*\s*[%+]?$`.
  - De-duplicates lines longer than 20 chars.
- `extractMainText(page): Promise<string>`: `raw = body.innerText` (falls back to `""`). The cleaned text is used only if it is ≥200 chars and ≥10 % of the raw length; otherwise `tidyText(raw)`.

### 4.12 `extract/run_execute_url.ts`

A dev script. It calls `extractContent` on a hard-coded Google Doc and `https://api.coingecko.com/api/v3/ping` with `maxPages: 10`, then prints the count. It also claims output was saved to `storage/key_value_stores/default/OUTPUT.json`, which is false: storage is in-memory and nothing writes that file.

### 4.13 `read_chain_tool/src/clients/viem-client.ts`

- Side effect on import: `import "dotenv/config"` loads `.env` from the process cwd.
- `knownChains`: 1 mainnet, 11155111 sepolia, 137 polygon, 10 optimism, 42161 arbitrum, 8453 base.
- `clients: Map<number, PublicClient>`: a module-global cache that is never invalidated.
- `rpcUrlFor(chainId)` (internal): `RPC_URL_<id>`, else `SEPOLIA_RPC_URL` (for 11155111), else `MAINNET_RPC_URL` (for 1). The value is trimmed; an empty value counts as undefined.
- `supportedChainIds(): number[]`: scans `process.env` for non-empty `RPC_URL_<digits>`, adds 1 and 11155111 if their fallbacks are set, and returns the ids sorted.
- `getPublicClient(chainId): PublicClient`: returns the cached client if there is one. No URL → `ReadChainError("UNSUPPORTED_CHAIN")` with a hint listing the configured ids and `details.field="chain_id"`. Unknown chains go through `defineChain` (name `Chain <id>`, ETH 18 decimals). Transport: `http(url, {timeout: 15_000, retryCount: 2})`.

### 4.14 `read_chain_tool/src/errors.ts`

- `READ_ERRORS` (reason → shared code, message, optional hint):

| Reason | Code | Message (abridged) |
|---|---|---|
| INVALID_INPUT | INVALID_INPUT | Invalid arguments. |
| INVALID_BLOCK_RANGE | INVALID_INPUT | to_block must be ≥ from_block. |
| UNSUPPORTED_CHAIN | INVALID_INPUT | This chain_id is not supported. |
| CONTRACT_CALL_FAILED | INVALID_INPUT | Contract call reverted or returned no data (+ hint) |
| HISTORICAL_STATE_UNAVAILABLE | INVALID_INPUT | State for the block not available (+ archive-node hint) |
| TX_NOT_FOUND | REFERENCE_NOT_FOUND | Transaction not found (+ hint) |
| BLOCK_NOT_FOUND | REFERENCE_NOT_FOUND | Block does not exist (+ hint) |
| RPC_UNAVAILABLE | UPSTREAM_ERROR | RPC unavailable or rejected |
| RPC_RATE_LIMITED | RATE_LIMITED | RPC rate limiting |
| RPC_TIMEOUT | TIMEOUT | RPC did not respond (+ retry-once hint) |
| INTERNAL_ERROR | INTERNAL_ERROR | Internal tool failure. |

- `type ReadErrorReason`; re-exports the types `ErrorDetail` and `ToolErrorPayload`.
- `class ReadChainError extends Error`:
  - Fields `name = "ReadChainError"`, `reason`, `hint`, `details`.
  - The constructor message is `internalMessage ?? catalog message`, for logs only.
  - `toToolError()` builds a shared `ToolError` from the catalog, with hint override, details, and `cause` set to the original cause or `this`.
- `invalidInputError(zodError)`: `INVALID_INPUT`, with details built from the zod issues (`field` = path joined by `.`).
- `HISTORICAL_STATE_PATTERNS`: `/archive/`, `/missing trie node/`, `/historical state/`, `/state (is )?(not available|unavailable)/`, `/pruned/`.
- `isRpcLayerError(e)` (internal): true for `HttpRequestError`, `WebSocketRequestError`, `RpcRequestError` or `RpcError`.
- `classifyError(error): ReadChainError`. Checks run in order:
  1. Already a `ReadChainError` → returned unchanged.
  2. `ZodError` → `INVALID_INPUT`.
  3. viem `BaseError`, using `walk()` to search the cause chain:
     - revert or zero-data → `CONTRACT_CALL_FAILED`
     - `BlockNotFound` → `BLOCK_NOT_FOUND`
     - `TransactionNotFound` or `TransactionReceiptNotFound` → `TX_NOT_FOUND`
     - `TimeoutError` → `RPC_TIMEOUT`
     - HTTP/RPC status 429 or `LimitExceededRpcError` → `RPC_RATE_LIMITED`
     - an RPC-layer error whose message matches a historical pattern → `HISTORICAL_STATE_UNAVAILABLE`, otherwise `RPC_UNAVAILABLE`.
  4. Anything else → `INTERNAL_ERROR`.

### 4.15 `read_chain_tool/src/readers/common.ts`

- Schemas: `AddressSchema` (`^0x[a-fA-F0-9]{40}$`); `HashSchema` (64 hex); `BlockRefSchema` = `"latest"|"pending"|"safe"|"finalized"|"earliest"` or a non-negative int.
- `jsonSafe<T>(value)`: JSON round trip with bigint → string.
- `resolveBlock(client, ref?)`:
  - `"pending"` → `{blockNumber:null, blockHash:null, blockTag:"pending"}`.
  - Otherwise `getBlock` by `latest` (default), number or tag → `{blockNumber, blockHash, blockTag: undefined}`.
  - Throws a plain `Error` if the block number or hash is null.
- `success(operation, chain_id, data, provenance?)` → `{success:true, operation, chain_id, data: jsonSafe(data), provenance?}`.
- `interface ReadFailure { success:false; operation; chain_id: number|null; data:null; reason; error: ToolErrorPayload; cause? }`.
- `failure(operation, chain_id, error)`: classifies the error and builds the payload. `cause` is attached as a **non-enumerable** property.
- `rawChainId(raw)`: `chain_id` if it is a number, else null. Safe on null input.
- `safeRead(operation, chainId, fn)`: try/catch → `failure`.

### 4.16 Readers

Every reader `safeParse`s its own schema. A parse failure returns `failure(op, rawChainId(raw), zodError)`. Every RPC call runs inside `safeRead`, so readers return `ReadFailure` and never throw. "Pinned" reads pass `blockNumber` from `resolveBlock`, or `blockTag:"pending"`. Provenance is `{block_number, block_hash, state_pinned: blockNumber !== null}`.

| Reader | Schema fields (defaults) | RPC calls | Output `data` |
|---|---|---|---|
| `contractRead` | `chain_id`, `contract_address`, `action` ∈ read_function/get_bytecode, `abi?` (array of records), `function_name?`, `args` (default `[]`), `block_reference?` | `getBlock`, then `getCode` or `readContract` | bytecode: `{action, contract_address, bytecode, has_code, code_size_bytes}`; function: `{action, contract_address, function_name, args, result}` + provenance |
| `accountRead` | `chain_id`, `address`, `include` ⊆ balance/nonce/code/code_classification (default all), `block_reference?` | `getBlock`, `getBalance`, `getTransactionCount`, `getCode` | `{address, balance:{raw, formatted_wei}, nonce, code, classification:{type, is_contract_code_present, is_eip7702_delegated, delegation_target}}` + provenance |
| `transactionRead` | `chain_id`, `transaction_hash`, `include` ⊆ transaction/receipt/confirmations (default all) | `getTransaction` and `getTransactionReceipt` (allSettled), `getBlockNumber` | `{state, transaction?, receipt?, block_context?}` (no provenance) |
| `blockRead` | `chain_id`, `block_identifier`, `include_transactions` (default false) | `getBlock` | header fields (number, hash, parent_hash, timestamp, miner/fee_recipient, gas, base fee, roots, logs_bloom, transactions, transaction_count, withdrawals, blob gas, size_bytes, extra_data, nonce, difficulty, mix_hash) |
| `eventLogs` | `chain_id`, `contract_address`, `from_block` (int ≥0), `to_block` (int or `"latest"`), `topics?` (array of hash / null / hash[]), `max_logs` (1–2000, default 500) | `getBlockNumber` when latest; raw `eth_getLogs` | `{contract_address, from_block, to_block, logs_count, truncated, history_complete:false, logs}` |
| `storageRead` | `chain_id`, `contract_address`, `action` ∈ raw_slot/mapping_slot/nested_mapping_slot/account_proof, `slot?` (≤64 hex or decimal), `mapping_base_slot?`, `mapping_keys?` (1–5 of `{key, key_type ∈ address/uint256/bytes32/bool}`), `block_reference?` | `getBlock`, then `getStorageAt` or `eth_getProof` | slot: `{contract_address, action, slot, raw_value}`; proof: `{address, proof}` + provenance |

Per-reader rules:

- **contractRead**: the `superRefine` for `read_function` requires a non-empty ABI and `function_name`. Exactly one ABI function must match the name and argument count: none → error "no matching", several → "overloaded". The match must be `view` or `pure`.
- **accountRead**: EIP-7702 delegation is detected when the code starts with `0xef0100` and has length 48. The delegation target is then `0x` + `code.slice(8)`.
- **transactionRead**: rejections other than not-found are rethrown, so a timeout is not misreported as not found. When both tx and receipt are missing → `TX_NOT_FOUND`. `state` is the receipt status, or `"mined_receipt_unavailable"`, or `"pending_or_unconfirmed"`. `confirmations` = head − receipt block + 1.
- **eventLogs**: numeric `to_block < from_block` → `INVALID_BLOCK_RANGE` (before any RPC). All logs are fetched first, then sliced to `max_logs` locally. There is no limit on block-range width.
- **storageRead**: `raw_slot` must fit in uint256, else `INVALID_INPUT`. For mapping slots, each key in turn computes `current = keccak256(abi.encode(key, current))`. `account_proof` calls `eth_getProof(addr, [], hexBlock | "pending")`. A missing value becomes 32 zero bytes. The internal `toWord()` helper is defined but never called.

### 4.17 `read_chain_tool/src/mcp/read-chain-tool.ts`

- `OPERATIONS`: maps each of the six operation names to `{run, fields}`. `fields` comes from `Object.keys(<ReaderSchema>.shape)`.
- `ReadChainInputShape` (flat zod raw shape). `operation` (enum) and `chain_id` (positive int) are required. These fields are optional, each with an LLM-facing `.describe`:
  - `contract_address`, `block_reference`, `action` (union of the contract and storage actions), `include` (union of the account and tx include arrays)
  - `abi`, `function_name`, `args`
  - `address`, `transaction_hash`, `block_identifier`, `include_transactions`
  - `from_block`, `to_block`, `topics`, `max_logs`
  - `slot`, `mapping_base_slot`, `mapping_keys`
  The shape sets no defaults; each reader applies its own.
- `ReadChainSchema = z.object(ReadChainInputShape)`; `type ReadChainInput`; `READ_CHAIN_DESCRIPTION` is the LLM tool description.
- `toToolError(failure)` (internal): builds a `ToolError` from `failure.error`, with `cause = failure.cause`.
- `readChain(args, ctx={}): Promise<{operation, chain_id, data, provenance?}>`:
  - Unknown operation → `INVALID_INPUT`.
  - Any defined field outside the operation's allowed set → `INVALID_INPUT` with `details[{field, issue:"not used by operation X"}]`.
  - Runs `abortable(op.run(rest), ctx.signal)`. On cancel it returns `CANCELLED` immediately, while the RPC call finishes in the background and its result is dropped.
  - A failure result → throws the shared `ToolError`.
- `readChainTool: ToolDef = defineTool({name:"read_chain", …})`: used only by this package's tests. The production registration is in `mcp/registry.ts`.

### 4.18 `resolve_tool/src/types.ts`

- `Source = {USER, EXTERNAL}`.
- `Category` = `ethereum_name`, `contact_name`, `phone_number`, `email_id`, `public_address`, `transaction_hash`, `number`.
- `PLACEHOLDER_PREFIX`: Category → `Placeholder_Eth_name`, `Placeholder_Contact_name`, `Placeholder_Phone_number`, `Placeholder_Email_id`, `Placeholder_Public_address`, `Placeholder_Transaction_hash`, `Placeholder_Number`.
- Interfaces:
  - `ResolveContext {userId, sessionId, source}`
  - `ResolveArguments {placeholder, tag}`
  - `PlaceholderRecord {userId, sessionId, source, placeholderName, placeholderValue, category, createdAt}`
  - `ResolutionCandidate {userId, sessionId, source, sourcePlaceholder, sourceCategory, resolvedValue, resolver}`
  - `StoredResolution {candidate, resolvedPlaceholder, resolvedIndex, resolvedAt}`
  - `ResolveStatus = SUCCESS|UNRESOLVED|ERROR`
  - `ResolveResponse {requestId, status, placeholder, tag, resolvedPlaceholder, resolver, unresolvedReason, warnings, errorCode}`

### 4.19 `resolve_tool/src/errors.ts`, `store.ts`, `index.ts`

- `class ResolveError extends Error { readonly code: string }`: `message` equals `code`, and `name` is `"ResolveError"`.
- `PlaceholderLookup {userId, sessionId, source, placeholderNames: ReadonlySet}` and `ResolvedLookup {…, resolvedNames}`.
- `interface ResolveStore`: `lookupPlaceholders`, `persistResolutions(candidates)`, `lookupResolved`, `close()`.
- `index.ts` re-exports the public API listed in §3a of the package (classes, providers, schema, store, types).

### 4.20 `resolve_tool/src/providers.ts`

- `ResolutionValue {value, resolver}`; `ProviderInput {category, value, userId}`; `interface ResolutionProvider { resolve(input) → ResolutionValue|null (sync or async) }`; `type AddressLookup`.
- `normalizeEthereumAddress(value: unknown) → string|null`: lowercases a valid 0x40-hex address, else null.
- `normalizeRecords` (internal): `{userId: {name: addr}}` → nested Maps with lowercased names.
- `PhonebookProvider(records)`: handles only `contact_name`. Lookup is per user and case-insensitive. Resolver name `"phonebook"`.
- `WalletNameProvider(records)`: handles `contact_name` and `ethereum_name`. Resolver name `"wallet_name"`.
- `createEnsPublicClient({rpcUrl?, timeoutMs=10000, retryCount=2})`: a mainnet viem client. The URL comes from `rpcUrl`, else `ETHEREUM_MAINNET_RPC_URL`, else `MAINNET_RPC_URL`, else `ETH_RPC_URL`, else viem's default public transport.
- `EnsProvider(optionsOrLookup?)`: accepts a function, or `{lookup}`, or `{client|rpcUrl|timeoutMs|retryCount}`. The default lookup is `client.getEnsAddress({name: normalize(name.trim())})`, which returns null on any error. It handles only `ethereum_name`, with resolver name `"ens"`. Getter `client`.
- `providerInput(category, value, context)` (exported from the file, not from index): builds a `ProviderInput`.

### 4.21 `resolve_tool/src/resolve-tool.ts`

- `RESOLVE_TOOL_SCHEMA`: an OpenAI-style function schema `resolve`. Parameters `placeholder` (string, 1–128) and `tag` (Category enum); `additionalProperties:false`.
- `validateResolveContext(value) → ResolveContext`: non-object, or blank `userId`/`sessionId` → `INVALID_RESOLVE_CONTEXT`; source not USER/EXTERNAL → `INVALID_SOURCE`.
- Internal helpers:
  - `isPlainObject`
  - `parseCategory` → `INVALID_PLACEHOLDER_TAG`
  - `validateArguments`: the object must have exactly the keys `placeholder` and `tag` (else `INVALID_RESOLVE_ARGUMENT`); the placeholder must match `^<PREFIX[1-9]\d*>$` for the tag (else `PLACEHOLDER_TAG_MISMATCH`); its UTF-8 byte length must be ≤ max (else `RESOLVE_PLACEHOLDER_BYTE_LIMIT`); userId and sessionId must be ≤ the identifier limit (else `RESOLVE_IDENTIFIER_BYTE_LIMIT`).
- `ResolveToolOptions {providers? = [], maxPlaceholderBytes? = 128, maxIdentifierBytes? = 1024, ownsStore? = false}`.
- `class ResolveTool(store, options)`:
  - `#providerValue(category, value, ctx)`: tries the providers in order. A thrown error, or an invalid result (empty value, value >2048 bytes, or resolver name not matching `^[a-z0-9_.:-]{1,64}$`), sets `failed=true` and moves on to the next provider. The first valid result wins.
  - `call(args, ctx) → ResolveResponse`: **never throws**. `requestId` is a dash-less UUID. The resolve algorithm:
    1. Validate the context and arguments.
    2. `store.lookupPlaceholders` with the single name. If missing → `UNRESOLVED / PLACEHOLDER_NOT_FOUND`.
    3. Stored category differs from the tag → error `PLACEHOLDER_CATEGORY_MISMATCH`.
    4. Direct categories (number, phone_number, email_id, public_address, transaction_hash) use the stored value with resolver `vault_direct`. Others (contact_name, ethereum_name) go through the providers.
    5. No result → `UNRESOLVED` with reason `PROVIDER_ERROR` if any provider failed, else `NO_TRUSTED_RESOLUTION`.
    6. `store.persistResolutions([candidate])`. A missing entry → `RESOLVE_STORE_CONTRACT_VIOLATION`.
    7. `SUCCESS` with the `<ResolvedN>` placeholder and the stored resolver.
    A `ResolveError` sets `errorCode = code`. Any other exception sets `RESOLVE_TOOL_FAILED`, with status `ERROR`. `warnings` is always `[]`.
  - `lookupForExecution(resolvedNames, ctx) → Map<resolvedName, rawValue>`: a trusted host API. It validates the context and throws on error.
  - `close()`: closes the store only if `ownsStore`.

### 4.22 `resolve_tool/src/sqlite-store.ts`

- `class SQLiteResolveStore(path, {initialize?=true})`:
  - Resolves the path and runs `mkdirSync(dirname, {recursive, mode:0o700})`.
  - Opens with `new DatabaseSync` and sets `PRAGMA foreign_keys=ON`, `busy_timeout=5000`.
- `initializeSchema()`: creates the `resolve_entries` table and indexes (see §5).
- `seedPlaceholder(record)` (synchronous): the name must match the category prefix (else `INVALID_PLACEHOLDER_RECORD`) and the source must be valid (else `INVALID_SOURCE`). Any INSERT failure → `PLACEHOLDER_CONFLICT`.
- `lookupPlaceholders(input)`:
  - An empty set returns an empty map.
  - `validateNames` enforces ≤512 names, each ≤128 chars, else `RESOLVE_PLACEHOLDER_LIMIT`.
  - Runs `SELECT … WHERE user_id=? AND session_id=? AND source=? AND placeholder_name IN (…)`.
  - A bad stored tag → `INVALID_CATEGORY`.
- `persistResolutions(candidates)`:
  - Pre-checks: ≤512 candidates. All must share one user, session and source with no duplicate placeholder (else `RESOLUTION_SCOPE_MISMATCH`). Each needs a non-empty value of ≤2048 bytes and a resolver matching the pattern (else `INVALID_RESOLUTION`).
  - Then `BEGIN IMMEDIATE`:
    - `next = COALESCE(MAX(resolved_index),0)+1` within the scope.
    - Per candidate: the row must exist (else `PLACEHOLDER_NOT_FOUND`) and the category must match (else `PLACEHOLDER_CATEGORY_MISMATCH`).
    - An unresolved row is `UPDATE`d with `<Resolved{next}>`, the index, value, resolver and timestamp, and `next++`.
    - An already-resolved row returns its stored resolution, which makes the call idempotent and ignores the new candidate value. A partially null resolved row → `RESOLUTION_ROW_INVALID`.
  - `COMMIT`. On any error, `ROLLBACK`. A non-`ResolveError` becomes `RESOLUTION_STORAGE_FAILED`.
- `lookupResolved(input)`: names must match `^<Resolved([1-9]\d*)>$` (else `INVALID_RESOLVED_PLACEHOLDER`). Selects by `resolved_placeholder IN (…)` and returns a map keyed by resolved name.
- `close()` is idempotent. `#ensureOpen` throws `RESOLVE_STORE_CLOSED`.
- `export type SQLiteValue = SQLInputValue`.

## 5. Protocols & data formats

### External endpoints

| Tool | Endpoint | Auth |
|---|---|---|
| fiat | `https://api.coingecko.com/api/v3/exchange_rates` | `x-cg-demo-api-key` / `x-cg-pro-api-key` header; demo key also as `x_cg_demo_api_key` query param |
| fiat | `https://api.coingecko.com/api/v3/simple/price?ids&vs_currencies&precision=full` | same |
| fiat | `https://api.coingecko.com/api/v3/search?query=` | `x-cg-demo-api-key` header only |
| get_abi | `https://api.etherscan.io/v2/api?module=contract&action=getabi` | `apikey` query param |
| get_abi | `https://api.etherscan.io/v2/api?module=proxy&action=eth_getStorageAt&position=<EIP-1967 slot>` | `apikey` |
| get_sol_code (stub) | `https://api.etherscan.io/v2/api?module=contract&action=getsourcecode` | `apikey` |
| extract | arbitrary http(s) URL; Google `docs.google.com/{document,spreadsheets,presentation}/d/<id>/export…` | none |
| read_chain | JSON-RPC over HTTP to `RPC_URL_<chainId>`: `eth_getBlockByNumber`, `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_call`, `eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_blockNumber`, `eth_getLogs`, `eth_getStorageAt`, `eth_getProof` (the first several via viem actions) | URL-embedded |
| resolve_tool EnsProvider | mainnet RPC (ENS registry/resolver via `getEnsAddress`) | URL-embedded |

### Timeouts and limits

| Item | Value |
|---|---|
| fiat / get_abi HTTP | `HTTP_TIMEOUT_MS` (config, default 10 000 ms) |
| get_sol_code stub | fixed 10 000 ms |
| extract direct fetch | 60 000 ms per URL (sequential) |
| extract crawl | navigation 20 s, handler 30 s, overall 60 s (crawl phase only), 1 retry, ≤10 pages, ≤5 start URLs, 10 000 chars/page, networkidle wait 5 s |
| read_chain viem transport | 15 000 ms, retryCount 2 |
| event_logs | max_logs 1–2000 (default 500), sliced after fetching |
| storage_read | mapping_keys 1–5 |
| resolve_tool | placeholder ≤128 bytes, ids ≤1024 bytes, value ≤2048 bytes, ≤512 names/batch, ENS 10 s / 2 retries |

There is no caching anywhere except the per-chain viem client cache in `viem-client.ts`.

### Database tables

| Table | DB | Accessed by | Columns |
|---|---|---|---|
| `contract_references` | app DB (`core/src/db`) | contract_reference.ts (read) | `name TEXT PK` (lowercase), `address TEXT NOT NULL`, `created_at INTEGER NOT NULL` |
| `calculator_references` | app DB | not this module; the `reference_calculator` wrapper's `DatabaseClient` | `name` (`<Placeholder_NumberN>`), `value REAL`, `created_at`, `user_id`, `session_id`; `UNIQUE (user_id, session_id, name)` (migrations "scope_calculator_references", "calculator_references_unique_per_chat") |
| `resolve_entries` | resolve_tool's own SQLite file (reference store; unused by core) | sqlite-store.ts | see below |

`resolve_entries`:
- Columns:
  - `user_id TEXT NOT NULL COLLATE BINARY`, `session_id TEXT NOT NULL COLLATE BINARY`
  - `source TEXT NOT NULL CHECK IN ('USER','EXTERNAL')`
  - `placeholder_name TEXT NOT NULL`, `placeholder_value TEXT NOT NULL`, `tag TEXT NOT NULL`
  - `resolved_placeholder TEXT`, `resolved_index INTEGER`, `resolved_value TEXT`, `resolver TEXT`
  - `created_at INTEGER NOT NULL`, `resolved_at INTEGER`
- `PRIMARY KEY(user_id, session_id, source, placeholder_name)`.
- `UNIQUE(user_id, session_id, source, tag, placeholder_value)`.
- `CHECK`: the five resolution columns are either all NULL or all non-NULL.
- Indexes:
  - unique partial `uq_resolve_session_resolved(user_id, session_id, source, resolved_placeholder) WHERE resolved_placeholder IS NOT NULL`
  - `ix_resolve_session_lookup(user_id, session_id, source, placeholder_name)`
  - `ix_resolve_session_counter(user_id, session_id, source, resolved_index)`
- Timestamps are epoch milliseconds.

### Environment variables

| Var | Default | Read by | Meaning |
|---|---|---|---|
| `FIAT_FETCH` | none (required) | fiat_exchange_rate.ts | CoinGecko API key; `CG-` prefix = demo key |
| `ABI_FETCH` | none (required) | get_abi_fetch_standalone.ts | Etherscan API key for ABI fetch |
| `ETHERSCAN_API_KEY` | none | get_sol_code.ts (stub; the live mcp copy also reads it) | Etherscan key for source fetch |
| `HTTP_TIMEOUT_MS` | 10000 | via `getConfig()` | fiat/get_abi request timeout |
| `RPC_URL_<chainId>` | none | viem-client.ts | RPC per chain; defines supported chains |
| `SEPOLIA_RPC_URL` | none | viem-client.ts | fallback for 11155111 (`.env.example`: publicnode Sepolia) |
| `MAINNET_RPC_URL` | none | viem-client.ts, resolve_tool providers | fallback for chain 1 / ENS |
| `ETHEREUM_MAINNET_RPC_URL`, `ETH_RPC_URL` | none | resolve_tool providers | ENS RPC (precedence: option > ETHEREUM_MAINNET > MAINNET > ETH) |
| `TEST_TX_HASH` | none | transaction-read.smoke.ts | Sepolia tx for smoke test |

### Output formats

- **fiat**: a plain-text block (see `fmt`).
- **get_abi**: `ParsedFunction[]`.
- **extract**: `ExtractedPage[]`.
- **read_chain**: `{operation, chain_id, data, provenance?}`. bigints are serialised as decimal strings. Balances are raw wei strings.
- **calculator**: `{reference: "<Placeholder_NumberN>", expression}`.
- **resolve**: `ResolveResponse`.

## 6. Interactions with other modules

1. **Contract-reference resolution.** `mcp_tools/build_txn`, `build_smart_txn` and `get_sol_code` call `getContractAddress(name)` when `to`/`contract_address` is not a 0x address. It does a synchronous `queryOne` against the app DB's `contract_references`.
2. **reference_calculator.** `mcp_tools/reference_calculator.referenceCalculator` resolves the chat scope: the `_meta` host first, falling back to `MCP_HOST_USER_ID`/`MCP_HOST_SESSION_ID`. It builds a `DatabaseClient` and calls `processReferenceExpression`:
   - `fetch(ref)`: first `findCalcResult(scope, ref)` (`SELECT value FROM calculator_references WHERE name=? AND user_id=? AND session_id=?`), an earlier result in this chat. Otherwise, if `isFirewallPlaceholder(ref)`, the value comes from `ReferenceGate.resolveArgs({value: ref}, scope)` (`chat/reference-gate.ts`, which writes `tool_resolutions` audit rows) and is parsed with `parseVaultNumber`, which accepts `1,000` thousands separators. Anything else is REFERENCE_NOT_FOUND.
   - `save(value)`: checks `throwIfAborted`, reserves the name `<Placeholder_NumberN>` with `reserveNumberName(scope)` (the vault's USER number counter via `VaultRepository.reserveIndex`, in one IMMEDIATE transaction), checks `throwIfAborted` again and INSERTs into `calculator_references` with the scope. A reserved-but-unsaved index is only a gap.
   - The runtime is wired in `mcp/host_runtime.ts` via `configureReferenceCalculatorRuntime`.
3. **fiat_fetch.** `mcp_tools/fiat_fetch.fiatFetch({base_asset, target_asset}, ctx)` calls `fetchExchangeRate(base, target, undefined, ctx.signal)`.
4. **get_abi.** `mcp_tools/get_abi.getAbi({contract_address, tag: 0|1, chain_id?}, ctx)` calls `extractContractAbi(address, tag, {chainId?, signal?})`. Proxy resolution is always on.
5. **extract.** `mcp_tools/extract.extract({urls (1–5), max_pages? (1–10)}, ctx)` calls `extractContent(urls, {maxPages?, signal?})`.
6. **read_chain.** `mcp_tools/read_chain.ts` re-exports `readChain`, `ReadChainSchema` and `READ_CHAIN_DESCRIPTION`. `mcp/registry.ts` registers them. Errors flow as `ReadFailure` → `ToolError`, and `defineTool` logs the cause and returns `isError`. `core/src/config/env.ts` parses the same `RPC_URL_<id>` variables for its own use (execution/simulation).
7. **resolve.** `mcp_tools/resolve.resolveMcp` validates `{placeholder, tag}` (strict zod schema) and calls `runtime.resolver.call(args, await runtime.getContext())`. `runtime` must be set via `configureResolveMcpRuntime`, which no code in `core/src` or `core/scripts` calls; only `core/test/mcp/resolve.test.ts` does. In production the call therefore throws `INTERNAL_ERROR` "Resolve tool is not configured". Core's actual placeholder resolution lives in `chat/vault-resolver.ts`, which re-implements the same rules (direct categories → `vault_direct`, `ethereum_name` → ENS) and imports only the `ResolveResponse` type, as its header comment explains. `chat/reference-gate.ts` imports `PLACEHOLDER_PREFIX` and `Category` from `resolve_tool/src/types.ts`.
8. **Cancellation.** fiat, get_abi and extract honour `AbortSignal` (via `withTimeout`/`AbortSignal.any`/crawler teardown). read_chain uses `abortable()`. All of them map a cancel to `CANCELLED`, as verified by `core/test/mcp/cancellation.test.ts`.

## 7. Error model

- **Shared `ToolError`** (`core/src/mcp/utils/errors.ts`, catalog defined there). Codes raised by this module:
  - Calculator: `INVALID_INPUT`, `REFERENCE_NOT_FOUND`, `REFERENCE_LOOKUP_FAILED`, `REFERENCE_DATA_INVALID`, `RESULT_SAVE_FAILED`.
  - Fiat: `INVALID_INPUT`, `INTERNAL_ERROR`, `TIMEOUT`, `CANCELLED`, `EXCHANGE_RATE_UPSTREAM_FAILED`, `UPSTREAM_RATE_LIMITED`, `ASSET_NOT_FOUND`, `RATE_UNAVAILABLE`.
  - get_abi: `INVALID_INPUT`, `INTERNAL_ERROR`, `TIMEOUT`, `CANCELLED`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `CONTRACT_NOT_VERIFIED`.
  - extract: `INVALID_INPUT`, `CANCELLED`, `INTERNAL_ERROR`, `UPSTREAM_ERROR`, `TIMEOUT`.
  - read_chain: via `READ_ERRORS` → `INVALID_INPUT`, `REFERENCE_NOT_FOUND`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `TIMEOUT`, `INTERNAL_ERROR`; `CANCELLED` via `abortable`.
  - Public messages never include URLs or provider text. Raw errors travel in `cause`, which is server-side only.
- **`ReadChainError`** (`reason` ∈ the 11 `READ_ERRORS` keys) is an internal precursor to `ToolError`. Readers return `ReadFailure` objects rather than throwing.
- **`ResolveError(code)`**, string codes:
  - Validation: `INVALID_RESOLVE_CONTEXT`, `INVALID_SOURCE`, `INVALID_PLACEHOLDER_TAG`, `INVALID_RESOLVE_ARGUMENT`, `PLACEHOLDER_TAG_MISMATCH`.
  - Size limits: `RESOLVE_PLACEHOLDER_BYTE_LIMIT`, `RESOLVE_IDENTIFIER_BYTE_LIMIT`, `RESOLVE_PLACEHOLDER_LIMIT`.
  - Data checks: `PLACEHOLDER_CATEGORY_MISMATCH`, `INVALID_CATEGORY`, `INVALID_PLACEHOLDER_RECORD`, `PLACEHOLDER_CONFLICT`, `RESOLUTION_SCOPE_MISMATCH`, `INVALID_RESOLUTION`, `PLACEHOLDER_NOT_FOUND`, `RESOLUTION_ROW_INVALID`, `INVALID_RESOLVED_PLACEHOLDER`.
  - Store failures: `RESOLUTION_STORAGE_FAILED`, `RESOLVE_STORE_CLOSED`, `RESOLVE_STORE_CONTRACT_VIOLATION`.
  - `RESOLVE_TOOL_FAILED` is a response-level code, not thrown.
  - `ResolveTool.call` converts all of these into a `ResolveResponse` with `status: "ERROR"`. Unresolved outcomes use `unresolvedReason` ∈ `PLACEHOLDER_NOT_FOUND`, `NO_TRUSTED_RESOLUTION`, `PROVIDER_ERROR`.
- **Stub error classes** `BuildTxnError`, `BuildSmartTxnError`, `GetSolCodeError` are plain `Error` subclasses whose messages start with `"Error: "`. They are not used at runtime.

## 8. Tests

| File | What it verifies |
|---|---|
| read_chain_tool/src/tests/errors.test.ts | Offline. viem errors (archive 403, missing trie node, timeout, 503, 429, -32005, block/tx not found, zero data), unknown errors and early reader failures map to the right reason, shared code, category and retryable. Provider URLs never leak; the private cause is present |
| read_chain_tool/src/tests/read-chain-tool.test.ts | Offline in-memory MCP server and client. tools/list schema (operation enum, required fields, descriptions); cross-operation fields rejected; missing required field; wrong action; bad block range; unsupported chain hint; unreachable RPC → retryable `UPSTREAM_ERROR` without URL leak; bad operation rejected |
| read_chain_tool/src/tests/read-chain-tool.smoke.ts | Live Sepolia: block_read, account_read and storage_read through `readChainTool.run` |
| read_chain_tool/src/tests/{account,block,contract,storage,transaction}-read.smoke.ts, event-logs.smoke.ts | Live Sepolia call per reader (WETH `0xfff9…6b14`). transaction-read needs `TEST_TX_HASH` |
| resolve_tool/tests/resolve-tool.test.ts | Sequential `<Resolved1>`/`<Resolved2>`; direct categories → `vault_direct`; no provider → `NO_TRUSTED_RESOLUTION`; failing provider falls back; all fail → `PROVIDER_ERROR`; absent placeholder; idempotence; user/session/source isolation; tag mismatch; extra args rejected; `lookupForExecution` scope |
| resolve_tool/tests/store-providers.test.ts | Counter continuity; atomic rollback; category mismatch; `<Resolved0>` rejected; unique value per session; same name in another session; address normalisation; phonebook case and user scope; wallet aliases; ENS stub lookup; **live** mainnet ENS `vitalik.eth` and non-existent/invalid names; context validation |
| core/test/mcp/reference-calculator.test.ts (outside module) | Lexer placeholder vs `<`; `collectReferences`; rejected input never touches the store; `parseVaultNumber`; gate-backed resolution, per-chat scoping, result reuse and shared counter, same name in two chats, gate lookup for other tools, MCP_HOST fallback, failure codes |
| core/test/mcp/cancellation.test.ts (outside module) | get_abi, get_sol_code, fiat, read_chain, extract and calculator honour cancellation; fiat TIMEOUT vs CANCELLED |

Running them: read_chain_tool tests use `npx tsx src/tests/<file>.ts` per their headers (the package.json has no scripts). resolve_tool uses `npm test` → `tsx --test tests/*.test.ts`. Core's `npm test` covers `core/test/**` only. It does not run the nested tests.

## 9. Notes & observations

1. **Dead duplicates.** `core/src/tools/build_txn.ts`, `build_smart_txn.ts` and `get_sol_code.ts` are not imported anywhere. The registered tools use `core/src/mcp/mcp_tools/{build_txn,build_smart_txn,get_sol_code}.ts`, which duplicate the same logic (`ethToWei`, `coerce`, `maskNonCode`, etc.) but differ: they use `getContractAddress`, throw `ToolError`, and get_sol_code uses `HTTP_TIMEOUT_MS` and signals. In the stubs, `resolveReference` always returns `null` and its `key` variable is unused.
2. **resolve_tool runtime is unwired.**
   - Core imports only `resolve_tool/src/types.ts`. `ResolveTool`, `SQLiteResolveStore` and the providers have no importers outside the package.
   - `configureResolveMcpRuntime` is never called in `core/src`/`core/scripts`, so the registered `resolve` MCP tool fails with `INTERNAL_ERROR` unless a test configures it.
   - `chat/vault-resolver.ts` re-implements the resolve rules. It says it cannot import the package because of looser compiler settings.
   - `PLACEHOLDER_PREFIX`/`Category` are duplicated between `resolve_tool/src/types.ts` and `repositories/vault/vault.constants.ts`. The calculator uses the vault copy and `reference-gate.ts` uses the resolve_tool copy.
3. **Nested packages.**
   - `read_chain_tool/package.json` is a single line with name `"e2"`, no scripts and no `main`.
   - `resolve_tool/package.json` is `@e2/session-resolve-tool` 3.0.0, private, `engines.node >= 24` (for `node:sqlite`). Core declares `>=22.9`.
   - Neither package is a workspace dependency of core. Core imports their `.ts` files by relative path, and `core/tsconfig.json` **excludes both directories from typecheck**.
   - Neither has a local `node_modules`. `read_chain_tool/tsconfig.json`'s `paths` point to `./node_modules/...`, which does not exist, so it presumably needs a local install to typecheck standalone (unclear from code).
   - At runtime, Node resolves `viem`/`zod`/`dotenv` from `core/node_modules`.
4. **Env-var mismatch for Etherscan.** get_abi reads only `ABI_FETCH`, but its `cause` message says "set ABI_FETCH or ETHERSCAN_API_KEY". get_sol_code reads only `ETHERSCAN_API_KEY`. The root `core/.env.example` says to set both to the same key. `core/src/tools/.env.example` lists only `FIAT_FETCH` and `ABI_FETCH`.
5. **Fiat quirks.**
   - `resolveCoinId` always sends the demo header `x-cg-demo-api-key`, even for a pro key.
   - Pro keys still hit `api.coingecko.com`, not `pro-api.coingecko.com`.
   - When there is no exact symbol match, the search falls back to `coins[0]`, which may be a different asset.
   - `FIAT_FETCH` is read from `process.env` directly rather than through `getConfig()`.
   - The demo key is placed in query strings, so URLs contain the key. The code keeps URLs out of error messages for this reason.
6. **Calculator edge cases.**
   - `a < number_x` is rejected as a "malformed placeholder", because `PLACEHOLDER_LIKE` matches `<` followed by `number` in any case.
   - Only one unary sign is allowed (`--a` errors), and a negative exponent needs parentheses (`a ^ -b` errors).
   - Only `<Placeholder_NumberN>` is a reference at lexer level; bare identifiers are rejected. Where a name's value lives (calculator_references or the vault) is the wrapper's job.
   - Non-finite results are always reported as "(overflow)", including NaN.
7. **Extract.**
   - `assertUrlAllowed` is explicitly a placeholder: there is no SSRF/private-IP filtering.
   - Redirects and enqueued same-host links are not re-checked.
   - The 60 s `TOTAL_TIMEOUT_MS` covers only the crawler phase. Direct fetches run sequentially at up to 60 s each before it.
   - `run_execute_url.ts` prints a storage path that is never written.
   - `clean.ts` reads Readability from disk at import time.
8. **read_chain.**
   - `storage-read.ts` defines `toWord()` but never uses it, and its `n < 0n` check is unreachable.
   - `event_logs` fetches the full range before truncating, with no block-span cap, and always reports `history_complete: false`.
   - `account_read` returns `balance.formatted_wei`, identical to `raw`.
   - The viem client cache never refreshes after env changes.
   - `viem-client.ts` imports `dotenv/config` as a side effect.
   - The nested README documents an error code `RPC_READ_FAILED` and a test list that predate the current `READ_ERRORS` catalog and test files.
9. **`core/src/tools/README.md` is stale.** It says `read_chain_tool/` "remains at the repository root", but the directory lives in `core/src/tools/`. It also says each tool "must not import any MCP … code", yet `read-chain-tool.ts` imports `defineTool` and the others import `mcp/utils/errors`.
10. **`ResolveResponse.warnings`** is always empty: nothing pushes to it.
