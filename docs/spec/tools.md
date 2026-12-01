# Tool implementations (`core/src/mcp/mcp_tools`)

## 1. Purpose & scope

`core/src/mcp/mcp_tools` holds both the MCP tool adapters and the business logic behind them: building native and contract-call transactions, the reference calculator, exchange rates from CoinGecko, ABI and Solidity source lookups from Etherscan, web/document extraction (crawlee + Playwright + Readability), read-only EVM chain reads (viem), contact/ENS resolution, exact conversion, the token registry and Uniswap swap building. **The former `core/src/tools/` folder no longer exists**: commit `13ab463` moved it into this directory (files that were stale stubs there were deleted, and the legacy `resolve_tool` package was removed in `3dba7f7`/`ec1ae90`). This document covers the implementation files; registration, identity and error envelopes are in [mcp.md](mcp.md), exact conversion and swaps in [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md).

| File | Lines | Role |
|---|---|---|
| [README.md](../../core/src/mcp/mcp_tools/README.md) | 41 | Moved readme (extract firewall hook; partly stale) |
| [build_txn.ts](../../core/src/mcp/mcp_tools/build_txn.ts) | 98 | Native transfer builder (live) |
| [build_smart_txn.ts](../../core/src/mcp/mcp_tools/build_smart_txn.ts) | 157 | Contract-call builder with annotations (live) |
| [swap_tokens.ts](../../core/src/mcp/mcp_tools/swap_tokens.ts) | 189 | Uniswap V3 swap builder |
| [to_base_units.ts](../../core/src/mcp/mcp_tools/to_base_units.ts) | 245 | Exact conversion |
| [lookup_token.ts](../../core/src/mcp/mcp_tools/lookup_token.ts) | 114 | Token and Uniswap deployment registry |
| [calculator_relational.ts](../../core/src/mcp/mcp_tools/calculator_relational.ts) | 400 | Arithmetic/relational expression evaluator |
| [reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) | 181 | Calculator adapter (scope, gate, save, origin) |
| [contract_reference.ts](../../core/src/mcp/mcp_tools/contract_reference.ts) | 36 | `contract_references` lookup (chain-aware) |
| [fiat_exchange_rate.ts](../../core/src/mcp/mcp_tools/fiat_exchange_rate.ts) / [fiat_fetch.ts](../../core/src/mcp/mcp_tools/fiat_fetch.ts) | 213 / 11 | CoinGecko rates |
| [get_abi_fetch_standalone.ts](../../core/src/mcp/mcp_tools/get_abi_fetch_standalone.ts) / [get_abi.ts](../../core/src/mcp/mcp_tools/get_abi.ts) | 273 / 26 | Etherscan ABI, proxy resolution |
| [get_sol_code.ts](../../core/src/mcp/mcp_tools/get_sol_code.ts) | 306 | Etherscan source and function extraction |
| [resolve.ts](../../core/src/mcp/mcp_tools/resolve.ts) | 207 | Contact/ENS resolution |
| [extract.ts](../../core/src/mcp/mcp_tools/extract.ts) | 117 | Extract adapter with firewall scan hook |
| [extract/extract.ts](../../core/src/mcp/mcp_tools/extract/extract.ts) | 179 | Validation, direct fetch, Playwright crawl |
| [extract/direct.ts](../../core/src/mcp/mcp_tools/extract/direct.ts) | 112 | Plain-HTTP fetch, Google export rewriting |
| [extract/routes.ts](../../core/src/mcp/mcp_tools/extract/routes.ts) | 55 | crawlee router, `ExtractedPage` |
| [extract/clean.ts](../../core/src/mcp/mcp_tools/extract/clean.ts) | 81 | Readability/boilerplate stripping |
| [extract/run_execute_url.ts](../../core/src/mcp/mcp_tools/extract/run_execute_url.ts) | 17 | Manual dev script |
| [read_chain.ts](../../core/src/mcp/mcp_tools/read_chain.ts) | 51 | Wrapper saving balances/values as references |
| [read_chain_tool/package.json](../../core/src/mcp/mcp_tools/read_chain_tool/package.json), tsconfig.json, README.md (1253 lines, partly stale) | — | Nested package metadata (the reader sources below are imported by relative path) |
| [read_chain_tool/src/clients/viem-client.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/clients/viem-client.ts) | 60 | Per-chain cached viem client |
| [read_chain_tool/src/errors.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/errors.ts) | 196 | `ReadChainError`, classifier |
| [read_chain_tool/src/mcp/read-chain-tool.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/mcp/read-chain-tool.ts) | 182 | Flat schema and operation router |
| [read_chain_tool/src/readers/{common,contract-read,account-read,transaction-read,block-read,event-logs,storage-read}.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/readers/) | 67 / 109 / 47 / 56 / 34 / 42 / 77 | Readers |
| [read_chain_tool/src/tests/](../../core/src/mcp/mcp_tools/read_chain_tool/src/tests/) | 79 + 108 offline tests, 8-18 each smoke | Offline tests and live Sepolia smoke scripts |
| [../../math/exact-arithmetic.ts](../../core/src/math/exact-arithmetic.ts) | 119 | BigInt rational arithmetic used by `to_base_units` |

## 2. Architecture

```
 core/src/mcp/registry.ts  (defineTool entries, see mcp.md)
        │
        ▼ handler (adapter + implementation live in the same folder)
 build_txn / build_smart_txn ──► contract_reference.getContractAddress ──► app DB contract_references
 reference_calculator ──► calculator_relational.processReferenceExpression ──► reference gate (vault) + vault counter
 to_base_units ──► math/exact-arithmetic ; lookup_token registry ; RPC decimals() for unregistered tokens
 swap_tokens ──► lookup_token registry ; RPC (pool discovery, quote) ; ExecutionStep[]
 fiat_fetch ──► fiat_exchange_rate ──► api.coingecko.com
 get_abi ──► get_abi_fetch_standalone ──► api.etherscan.io/v2 ;  get_sol_code ──► api.etherscan.io/v2
 resolve ──► vault + phonebook ; ENS via viem (RPC_URL_1 / MAINNET_RPC_URL, fallback public RPCs)
 extract ──► extract/extract.ts ─► direct.ts (HTTP) | PlaywrightCrawler ─► routes.ts ─► clean.ts ; scan hook → Input Firewall
 read_chain ──► read_chain_tool readers ──► viem http transport (RPC_URL_<id>)
```

Data flow for extraction:

```
urls ─► validate (<=5, max_pages 1..10, http/https only) ─► for each: fetchDirect
          ├─ text/json/csv/xml or Google export ─► ExtractedPage (direct)
          ├─ HTML / bot-block / network error   ─► browserUrls
          └─ unsupported / Google sign-in       ─► failures
        browserUrls ─► PlaywrightCrawler(maxRequestsPerCrawl = maxPages - direct pages,
                       same-hostname link following, 60 s global teardown)
        ─► pages.slice(0, maxPages)  (or TIMEOUT / UPSTREAM_ERROR if empty) ─► scan hook (verdict ignored)
```

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | Defined in | Used by |
|---|---|---|
| `getContractAddress` | contract_reference.ts | `build_txn.ts`, `build_smart_txn.ts`, `get_sol_code.ts` |
| `processReferenceExpression`, `isFirewallPlaceholder`, `DatabaseClient` | calculator_relational.ts | `reference_calculator.ts`; `core/test/mcp/reference-calculator.test.ts` |
| `fetchExchangeRate` | fiat_exchange_rate.ts | `fiat_fetch.ts` |
| `extractContractAbi` | get_abi_fetch_standalone.ts | `get_abi.ts` |
| `extractContent` | extract/extract.ts | `extract.ts`, `core/test/mcp/cancellation.test.ts` |
| `READ_CHAIN_DESCRIPTION`, `ReadChainSchema`, `readChain` (raw) | read_chain_tool/src/mcp/read-chain-tool.ts | `read_chain.ts` (wrapped) → `registry.ts` |
| `lookupToken`, `TOKENS`, `SWAP_CONTRACTS` | lookup_token.ts | `swap_tokens.ts`, `to_base_units.ts` |
| `resolveEnsAddress` | resolve.ts | `resolve.ts` itself (and tests) |

`extract/run_execute_url.ts` has no importer.

### 3b. Imports from other modules

| Import | From | Used by |
|---|---|---|
| `queryOne`, `execute` | `core/src/db/index.js` | contract_reference.ts |
| `ToolError`, `cancelled`, `withTimeout`, `throwIfAborted`, `abortable`, `ErrorCode`, `ERROR_CATALOG` | `core/src/mcp/utils/errors.js` | all tools |
| `defineTool`, `ToolContext`, `ToolDef` | `core/src/mcp/define_tool.js` | read-chain-tool.ts, tools |
| `PLACEHOLDER_PREFIX` (vault) | `core/src/repositories/vault/vault.constants.js` | calculator_relational.ts |
| `getConfig().tools.httpTimeoutMs` | `core/src/config/env.js` (`HTTP_TIMEOUT_MS`, default 10000) | fiat, get_abi |
| `ReferenceGate`, `ChatScope`, `ReferenceOrigin` | `chat/`, `transactions/intent-review` | calculator, to_base_units |

Third-party packages: `zod`, `viem` (+ `viem/chains`, `viem/ens`), `crawlee`, `playwright` (type), `@mozilla/readability`, `dotenv` (viem-client), `@modelcontextprotocol/sdk` (tests only). They resolve from `core/node_modules`. `read_chain_tool/` still has its own `package.json`/`tsconfig.json`, but core imports its `.ts` files by relative path.

## 4. Per-file reference

### 4.1 `calculator_relational.ts`

Purpose: evaluate arithmetic and relational expressions over `<Placeholder_NumberN>` references **and raw numeric literals** (a rate copied from a tool result, a constant such as `10^18`; literals have been accepted since the tools folder move, the earlier "references only" rule is gone). Evaluation is a hand-written recursive-descent parser; there is no `eval`/`Function`. Storage is abstracted behind an injected `DatabaseClient`. Arithmetic is floating point: exact base-unit conversion is `to_base_units` ([amount-conversion-and-swaps.md](amount-conversion-and-swaps.md)).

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
  [0-9]+(\.[0-9]+)?|\.[0-9]+ ([eE][+-]?[0-9]+)? → NUMBER (finite, else INVALID_INPUT "out of range")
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
- `<Placeholder_NumberN>` is the only reference form: a firewall number from the user's message or a result of an earlier call (both named from one vault counter). Bare identifiers are rejected with INVALID_INPUT before any lookup (see §6). Raw numeric literals are allowed.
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

### 4.2 `contract_reference.ts`

- `getContractAddress(reference: string, chainId?: number): string | null`. Synchronous. Runs `SELECT address FROM contract_references WHERE name = ? AND chain_id = ?` (or `chain_id IS NULL` when no chain id is given, legacy rows) with `reference.trim().toLowerCase()`. `assignContractReferenceChain(reference, chainId)` reassigns a legacy NULL-chain row.
- DB errors are not caught; callers map them to `REFERENCE_LOOKUP_FAILED`.
- Table `contract_references(name, address, created_at, chain_id)` (migration v1 plus the chain migration in `core/src/db/migrations/index.ts`).

### 4.3 `fiat_exchange_rate.ts`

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

### 4.4 `get_abi_fetch_standalone.ts`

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

### 4.5 `extract/extract.ts`

**Constants**

| Name | Value |
|---|---|
| `DEFAULT_MAX_PAGES` | 3 |
| `MAX_PAGES_CAP` | 10 |
| `MAX_START_URLS` | 5 |
| `MAX_CHARS_PER_PAGE` | 100 000 |
| `NAVIGATION_TIMEOUT_SECS` | 20 |
| `REQUEST_TIMEOUT_SECS` | 30 |
| `TOTAL_TIMEOUT_MS` | 60 000 |

- `interface ExtractOptions { maxPages?; signal?; scan?(content) }`: `scan` receives the concatenated page contents (called once after crawling, [extract.ts:176](../../core/src/mcp/mcp_tools/extract/extract.ts)); the MCP wrapper wires it to the Input Firewall with source `EXTERNAL` and **ignores the verdict**; re-exports `type ExtractedPage`.
- `assertUrlAllowed(url: URL, field): Promise<void>`: labelled a **placeholder** URL firewall. It only rejects non-`http:`/`https:` with `INVALID_INPUT`, and has no private-IP or metadata checks.
- `extractContent(startUrls: string[], options={}): Promise<ExtractedPage[]>`, in order:
  1. Validate: the array is non-empty and ≤5; `maxPages` is an integer from 1 to 10; each URL parses (`new URL(trim)`) and passes `assertUrlAllowed`. Errors are `INVALID_INPUT` with `details.field` such as `urls.N`.
  2. `throwIfAborted`, then `log.setLevel(LogLevel.OFF)` (crawlee logging would corrupt MCP stdio).
  3. Call `fetchDirect` for each URL **sequentially**. Results are sorted into pages, `browserUrls` and failures.
  4. If there are `browserUrls` and the budget (`maxPages − pages.length`) is above 0, build a `PlaywrightCrawler` with:
     - `createRouter(pages, MAX_CHARS_PER_PAGE)` as the request handler; a `failedRequestHandler` that records failures;
     - `maxRequestsPerCrawl = budget`, `maxRequestRetries: 1`, 20 s navigation and 30 s handler timeouts, headless;
     - a pre-navigation hook setting `waitUntil = "domcontentloaded"`;
     - `new Configuration({ persistStorage: false })`: in-memory storage, fresh per call.
     A 60 s timer and the abort signal both call `crawler.teardown()`.
  5. Crawler errors: aborted → `CANCELLED`; a message matching `executable doesn't exist|playwright install` → `INTERNAL_ERROR` "not configured"; otherwise `UPSTREAM_ERROR`.
  6. `throwIfAborted` runs again (`run()` resolves after teardown, and partial results are discarded).
  7. No pages: timed out → `TIMEOUT`; else `UPSTREAM_ERROR` with `details` = failures and `cause` = joined reasons.
  8. Return `pages.slice(0, maxPages)`.
- Side effects: launches Chromium through Playwright; outbound HTTP.

### 4.6 `extract/direct.ts`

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

### 4.7 `extract/routes.ts`

- `interface ExtractedPage { url; sourceType: "web2_api"|"webpage"|"document"|"file"; title; content; truncated }`.
- `toPage(url, sourceType, title, text, maxChars) → ExtractedPage`: truncates to `maxChars` and sets `truncated`.
- `createRouter(pages, maxChars)`: a crawlee `createPlaywrightRouter` with a default handler:
  - `application/json` response → pretty JSON, falling back to raw text, recorded as a `web2_api` page with no link following.
  - Otherwise: `waitForLoadState("networkidle", 5s)` (best effort), then `page.title()` and `extractMainText(page)` → a `webpage` page, then `enqueueLinks({strategy:"same-hostname", exclude:["**/*.pdf"]})`.

### 4.8 `extract/clean.ts`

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

### 4.9 `extract/run_execute_url.ts`

A dev script. It calls `extractContent` on a hard-coded Google Doc and `https://api.coingecko.com/api/v3/ping` with `maxPages: 10`, then prints the count. It also claims output was saved to `storage/key_value_stores/default/OUTPUT.json`, which is false: storage is in-memory and nothing writes that file.

### 4.10 `read_chain_tool/src/clients/viem-client.ts`

- Side effect on import: `import "dotenv/config"` loads `.env` from the process cwd.
- `knownChains`: 1 mainnet, 11155111 sepolia, 137 polygon, 10 optimism, 42161 arbitrum, 8453 base.
- `clients: Map<number, PublicClient>`: a module-global cache that is never invalidated.
- `rpcUrlFor(chainId)` (internal): `RPC_URL_<id>`, else `SEPOLIA_RPC_URL` (for 11155111), else `MAINNET_RPC_URL` (for 1). The value is trimmed; an empty value counts as undefined.
- `supportedChainIds(): number[]`: scans `process.env` for non-empty `RPC_URL_<digits>`, adds 1 and 11155111 if their fallbacks are set, and returns the ids sorted.
- `getPublicClient(chainId): PublicClient`: returns the cached client if there is one. No URL → `ReadChainError("UNSUPPORTED_CHAIN")` with a hint listing the configured ids and `details.field="chain_id"`. Unknown chains go through `defineChain` (name `Chain <id>`, ETH 18 decimals). Transport: `http(url, {timeout: 15_000, retryCount: 2})`.

### 4.11 `read_chain_tool/src/errors.ts`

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

### 4.12 `read_chain_tool/src/readers/common.ts`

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

### 4.13 Readers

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

### 4.14 `read_chain_tool/src/mcp/read-chain-tool.ts`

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

### 4.15 `get_sol_code.ts` (live)

Purpose: fetch verified Solidity source and optionally extract one function (all overloads). Unlike the other read tools it is self-contained in the adapter file (306 lines): reference-name resolution through `getContractAddress`, `maskNonCode`, `extractFunctions`, `parseSources`, `fetchSource` (Etherscan v2 `getsourcecode`, key `ETHERSCAN_API_KEY`, `HTTP_TIMEOUT_MS`, abort signal). One level of proxy implementation is followed. Output is plain text with `// ===== label: path =====` headers. Documented per tool in [mcp.md](mcp.md) 4.7.3. The earlier "stub" copies (`core/src/tools/build_txn.ts`, `build_smart_txn.ts`, `get_sol_code.ts`) were deleted with the folder move.

### 4.16 `build_txn.ts`, `build_smart_txn.ts`

Live builders documented in [mcp.md](mcp.md) 4.7.1-4.7.2: decimal-ETH to wei with BigInt, `parseAbi`/`encodeFunctionData`, `decodeAnnotatedCall` validation of `parameter_tags`, step `kind` classification (`erc20_transfer` for an exact `transfer(address,uint256)` with zero value), chain-aware `getContractAddress`. They log the amount and wei to stderr.

### 4.17 `lookup_token.ts`, `to_base_units.ts`, `swap_tokens.ts`, `math/exact-arithmetic.ts`

Specified in [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md).

### 4.18 `resolve.ts`

Contact/ENS resolver (207 lines) documented in [mcp.md](mcp.md) 4.7.4. It replaces the removed `resolve_tool` package (`ResolveTool`, `SQLiteResolveStore`, providers, `<ResolvedN>` placeholders): resolution now writes a `<Placeholder_Public_addressN>` into the chat's vault via `addPhonebookAddress`.

### 4.19 `reference_calculator.ts`, `read_chain.ts`, `extract.ts` adapters

`reference_calculator.ts` (181 lines): scope resolution (`currentCallHost()` else CLI fallback), reference fetch through the gate (`parseVaultNumber`), `formatCalcArg` storage via the vault counter (`saveNumberPlaceholder`), origin recording, rejection of `to_base_units` references; exports `saveNumberReference`. The old `calculator_references` table is dropped by a later migration (see `db/database.ts` comment on v30) and is no longer used. `read_chain.ts` (51 lines) saves account balances and transaction values as number references (`Number(value)`, precision loss above 2^53). `extract.ts` (117 lines): `ExtractSchema`, firewall scan hook (`createExtractScan`, log events `firewall_scan_failed`, `firewall_scan_skipped_no_identity`, `firewall_warmup_ready`, `firewall_warmup_failed`).

## 5. Protocols & data formats



### External endpoints

| Tool | Endpoint | Auth |
|---|---|---|
| fiat | `https://api.coingecko.com/api/v3/exchange_rates` | `x-cg-demo-api-key` / `x-cg-pro-api-key` header; demo key also as `x_cg_demo_api_key` query param |
| fiat | `https://api.coingecko.com/api/v3/simple/price?ids&vs_currencies&precision=full` | same |
| fiat | `https://api.coingecko.com/api/v3/search?query=` | `x-cg-demo-api-key` header only |
| get_abi | `https://api.etherscan.io/v2/api?module=contract&action=getabi` | `apikey` query param |
| get_abi | `https://api.etherscan.io/v2/api?module=proxy&action=eth_getStorageAt&position=<EIP-1967 slot>` | `apikey` |
| get_sol_code | `https://api.etherscan.io/v2/api?module=contract&action=getsourcecode` | `apikey` |
| extract | arbitrary http(s) URL; Google `docs.google.com/{document,spreadsheets,presentation}/d/<id>/export…` | none |
| read_chain | JSON-RPC over HTTP to `RPC_URL_<chainId>`: `eth_getBlockByNumber`, `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_call`, `eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_blockNumber`, `eth_getLogs`, `eth_getStorageAt`, `eth_getProof` (the first several via viem actions) | URL-embedded |
| resolve (ENS) | mainnet RPC via viem `getEnsAddress`: `RPC_URL_1` / `MAINNET_RPC_URL`, fallback `https://1rpc.io/eth`, `https://ethereum.publicnode.com` | URL-embedded |
| swap_tokens / to_base_units | `config.execution.rpcUrls[chainId]` JSON-RPC (`eth_chainId`, `eth_blockNumber`, `eth_call` for pool, quote, balance, allowance, decimals) | URL-embedded |

### Timeouts and limits

| Item | Value |
|---|---|
| fiat / get_abi HTTP | `HTTP_TIMEOUT_MS` (config, default 10 000 ms) |
| get_sol_code | `HTTP_TIMEOUT_MS` |
| extract direct fetch | 60 000 ms per URL (sequential) |
| extract crawl | navigation 20 s, handler 30 s, overall 60 s (crawl phase only), 1 retry, ≤10 pages, ≤5 start URLs, 100 000 chars/page, networkidle wait 5 s |
| read_chain viem transport | 15 000 ms, retryCount 2 |
| event_logs | max_logs 1–2000 (default 500), sliced after fetching |
| storage_read | mapping_keys 1–5 |
| swap/to_base_units RPC | swap client 15 000 ms; decimals read 10 000 ms, no retry |

There is no caching anywhere except the per-chain viem client cache in `viem-client.ts`.

### Database tables

| Table | DB | Accessed by | Columns |
|---|---|---|---|
| `contract_references` | app DB (`core/src/db`) | contract_reference.ts (read) | `name` (lowercase), `address`, `created_at`, `chain_id` (nullable legacy) |
| vault `placeholders` (number rows) | vault DB | `saveNumberPlaceholder` (calculator, `to_base_units`, `read_chain`) | scoped to user+chat; replaces the dropped `calculator_references` table |
| `reference_origins` | app DB | calculator, `to_base_units`, host adapter | see [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md) |

### Environment variables

| Var | Default | Read by | Meaning |
|---|---|---|---|
| `FIAT_FETCH` | none (required) | fiat_exchange_rate.ts | CoinGecko API key; `CG-` prefix = demo key |
| `ABI_FETCH` | none (required) | get_abi_fetch_standalone.ts | Etherscan API key for ABI fetch |
| `ETHERSCAN_API_KEY` | none | get_sol_code.ts | Etherscan key for source fetch |
| `HTTP_TIMEOUT_MS` | 10000 | via `getConfig()` | fiat/get_abi request timeout |
| `RPC_URL_<chainId>` | none | viem-client.ts | RPC per chain; defines supported chains |
| `SEPOLIA_RPC_URL` | none | viem-client.ts | fallback for 11155111 (`.env.example`: publicnode Sepolia) |
| `MAINNET_RPC_URL` | none | viem-client.ts, resolve.ts | fallback for chain 1 / ENS |
| `TEST_TX_HASH` | none | transaction-read.smoke.ts | Sepolia tx for smoke test |

### Output formats

- **fiat**: a plain-text block (see `fmt`).
- **get_abi**: `ParsedFunction[]`.
- **extract**: `ExtractedPage[]`.
- **read_chain**: `{operation, chain_id, data, provenance?}`. bigints are serialised as decimal strings. Balances are raw wei strings.
- **calculator**: `{reference: "<Placeholder_NumberN>", expression}`.
- **resolve**: `{status, placeholder?, message?}`.

## 6. Interactions with other modules

1. **Contract-reference resolution.** `build_txn`, `build_smart_txn` and `get_sol_code` call `getContractAddress(name, chainId)` when `to`/`contract_address` is not a 0x address (a synchronous `queryOne` on `contract_references`; the table is global, not scoped by user).
2. **reference_calculator.** Scope is the `_meta` host (else the CLI fallback). `fetch(ref)` reads `<Placeholder_NumberN>` through the reference gate (`ReferenceGate.resolveArgs`, which parses vault number rows); `save(value)` formats the double with `formatCalcArg`, reserves the next `<Placeholder_NumberN>` from the vault's number counter and inserts it (`saveNumberPlaceholder`, USER source). Wired in `host_runtime.ts` (`configureReferenceCalculatorRuntime`).
3. **fiat_fetch / get_abi / get_sol_code / extract / read_chain** are one-call adapters (or, for `get_sol_code`, self-contained) over the files in this folder; arguments are validated by zod before any network call.
4. **extract firewall hook.** After crawling, all page contents are scanned by the Input Firewall (`source: 'EXTERNAL'`); failures are only logged; the verdict is not enforced and pages are returned unchanged.
5. **resolve.** Uses the vault (`findMappingsByName`, `addPhonebookAddress`), phonebook `getContact`, and viem ENS; see [mcp.md](mcp.md) 4.7.4.
6. **swap_tokens / to_base_units.** Use the trusted host runtime for account, chain and RPC URL; see [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md).
7. **Cancellation.** fiat, get_abi, get_sol_code and extract honour `AbortSignal` (`withTimeout`/`AbortSignal.any`/crawler teardown); read_chain uses `abortable()`; all map a cancel to `CANCELLED` (see `core/test/mcp/cancellation.test.ts`).

## 7. Error model

Shared `ToolError` (`core/src/mcp/utils/errors.ts`). Codes raised here:

- Calculator: `INVALID_INPUT`, `REFERENCE_NOT_FOUND`, `REFERENCE_LOOKUP_FAILED`, `REFERENCE_DATA_INVALID`, `RESULT_SAVE_FAILED`.
- Builders: `INVALID_INPUT`, `INVALID_FUNCTION_SIGNATURE`, `ENCODING_FAILED`, `REFERENCE_*`.
- Fiat: `INVALID_INPUT`, `INTERNAL_ERROR`, `TIMEOUT`, `CANCELLED`, `EXCHANGE_RATE_UPSTREAM_FAILED`, `UPSTREAM_RATE_LIMITED`, `ASSET_NOT_FOUND`, `RATE_UNAVAILABLE`.
- get_abi / get_sol_code: `INVALID_INPUT`, `INTERNAL_ERROR`, `TIMEOUT`, `CANCELLED`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `CONTRACT_NOT_VERIFIED`, `FUNCTION_NOT_FOUND`.
- extract: `INVALID_INPUT`, `CANCELLED`, `INTERNAL_ERROR`, `UPSTREAM_ERROR`, `TIMEOUT`.
- read_chain: via `READ_ERRORS` -> `INVALID_INPUT`, `REFERENCE_NOT_FOUND`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `TIMEOUT`, `INTERNAL_ERROR`; `CANCELLED` via `abortable`. `ReadChainError` is an internal precursor; readers return `ReadFailure` objects rather than throwing.
- Swap/conversion/lookup: `INVALID_INPUT`, `ASSET_NOT_FOUND`, `INSUFFICIENT_FUNDS`, `UPSTREAM_ERROR`, `REFERENCE_*`, `RESULT_SAVE_FAILED`, `INTERNAL_ERROR`, `AUTOPAY_SESSION_INVALID` (from account selection).
- Public messages never include URLs or provider text; raw errors travel in `cause`, server side only.

## 8. Tests

| File | What it verifies |
|---|---|
| [read_chain_tool/src/tests/errors.test.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/tests/errors.test.ts) | Offline classification of viem errors; no URL leaks |
| [read_chain_tool/src/tests/read-chain-tool.test.ts](../../core/src/mcp/mcp_tools/read_chain_tool/src/tests/read-chain-tool.test.ts) | Offline in-memory MCP client/server: schema, cross-operation field rejection, errors |
| read_chain_tool/src/tests/*.smoke.ts | Live Sepolia smoke per reader (need RPC and `TEST_TX_HASH`) |
| [core/test/mcp/reference-calculator.test.ts](../../core/test/mcp/reference-calculator.test.ts) | Lexer/parser, gate scoping, saved results |
| [core/test/mcp/to-base-units.test.ts](../../core/test/mcp/to-base-units.test.ts), [core/test/unit/tools/{swap-tokens,token-registry}.test.ts](../../core/test/unit/tools/) | Conversion, swap, registry |
| [core/test/mcp/cancellation.test.ts](../../core/test/mcp/cancellation.test.ts) | Cancellation across tools |
| [core/test/mcp/extract-firewall.test.ts](../../core/test/mcp/extract-firewall.test.ts) | Extract firewall hook and logging |

The `read_chain_tool` tests run per file with `npx tsx` (no scripts in that package); core's `npm test` covers `core/test/**` only. The removed `resolve_tool` tests are gone.

## 9. Known issues / limitations / pending work

1. **No SSRF protection in `extract`.** `assertUrlAllowed` ([extract/extract.ts:34](../../core/src/mcp/mcp_tools/extract/extract.ts)) only checks the scheme; no private/loopback/link-local/metadata filtering, redirects and followed same-host links are not re-checked, and the URLs are chosen by the model. Direct fetches run sequentially at up to 60 s each before the 60 s crawl budget.
2. **Firewall verdict ignored for extracted content** ([extract/extract.ts:176](../../core/src/mcp/mcp_tools/extract/extract.ts); [extract.ts:83-113](../../core/src/mcp/mcp_tools/extract.ts)): untrusted page text (up to 100 000 characters per page, 5 URLs) is returned unsanitized to the model; firewall failures are only logged.
3. **`read_chain` precision loss** for balances/values saved as references (`Number(value)`, [read_chain.ts:28](../../core/src/mcp/mcp_tools/read_chain.ts)); other operations return raw values/addresses, bypassing reference masking.
4. **Builders log amounts** to stderr ([build_txn.ts:89](../../core/src/mcp/mcp_tools/build_txn.ts), [build_smart_txn.ts:148](../../core/src/mcp/mcp_tools/build_smart_txn.ts)).
5. **Calculator is floating point**; results are rounded to 15 significant digits when saved ([reference-gate.ts:44-58](../../core/src/chat/reference-gate.ts)). Edge cases: `a < number_x` is rejected as a malformed placeholder (`PLACEHOLDER_LIKE`), only one unary sign is allowed, a negative exponent needs parentheses, non-finite results are reported as "(overflow)".
6. **Etherscan key naming.** `get_abi` reads only `ABI_FETCH` (its error text claims `ETHERSCAN_API_KEY` works too); `get_sol_code` reads only `ETHERSCAN_API_KEY`. `FIAT_FETCH` is read from `process.env` directly, not `getConfig()`.
7. **Fiat quirks.** `resolveCoinId` always sends the demo header; pro keys still hit `api.coingecko.com`; unmatched search falls back to `coins[0]` (possibly a different asset); the demo key is placed in query strings (hence URLs are kept out of error messages).
8. **read_chain.** `event_logs` fetches the full range before truncating (no block-span cap, `history_complete` always false); `storage-read.ts` defines an unused `toWord()`; `account_read` returns `formatted_wei` identical to `raw`; the viem client cache never refreshes after env changes; `viem-client.ts` imports `dotenv/config`; the nested README predates the current error catalog.
9. **Nested package leftovers.** `read_chain_tool/package.json` is a single line (`"name":"e2"`) with no scripts, and `core/tsconfig.json` still excludes the old path `src/tools/read_chain_tool/**` ([tsconfig.json:18-20](../../core/tsconfig.json)); after the move the new location is not excluded, so its typecheck/path-alias behaviour (its own tsconfig uses `./node_modules` paths) should be verified.
10. **`mcp_tools/README.md` is stale** (describes `core/src/tools` layout, says tools must not import MCP code while `read-chain-tool.ts` imports `defineTool`; mentions `read_chain_tool` "at the repository root").
11. **Registry/doc drift**: the `reference_calculator` description allows raw numbers (as the code does) while older docs said the opposite; `check-mcp.ts` expects an outdated tool list ([mcp.md](mcp.md) 4.8).
12. **Prior doc errors fixed here**: this file previously described `core/src/tools/` with stub copies of `build_txn`, `build_smart_txn`, `get_sol_code` and the unwired `resolve_tool` package; those no longer exist. Swap/conversion-specific issues (no deadline, decimals trust, USDT-only reset) are in [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md) section 9.
