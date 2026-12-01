# Amount conversion, calculators, token registry and Uniswap swaps

## 1. Purpose & scope

This document specifies the tools that turn user-level amounts into on-chain quantities and build token swaps:

- `to_base_units`: exact decimal → integer base-unit conversion (the contract for it is in [docs/exact-amount-conversion.md](../exact-amount-conversion.md); this spec does not repeat that text and only records how the code relates to it);
- `reference_calculator`: floating-point arithmetic/comparison over saved numeric references (builder-facing), plus the reviewer's separate exact comparison helper;
- `lookup_token` and the local token / Uniswap deployment registry;
- `swap_tokens`: Uniswap V3 exact-input single-hop swaps with exact approvals, slippage and dependency steps;
- how the tagged-call policy, the simulator and the reviewer treat these steps.

Common rule: **the LLM never sees real amounts or hidden numbers.** Amounts are `<Placeholder_NumberN>` references stored in the encrypted vault; the host resolves them inside tool calls. The only real quantities returned to the model are public quote figures and gas numbers (section 9).

| File | Lines | Role |
|---|---|---|
| [core/src/mcp/mcp_tools/to_base_units.ts](../../core/src/mcp/mcp_tools/to_base_units.ts) | 245 | `to_base_units` tool: asset/decimals resolution, provenance expansion, save |
| [core/src/math/exact-arithmetic.ts](../../core/src/math/exact-arithmetic.ts) | 119 | `decimalRational`, `exactArithmetic`, `rationalToBaseUnits` (BigInt rationals) |
| [core/src/mcp/mcp_tools/reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) | 181 | `reference_calculator` adapter: scope, reference lookup, save, origin record |
| [core/src/mcp/mcp_tools/calculator_relational.ts](../../core/src/mcp/mcp_tools/calculator_relational.ts) | 400 | Lexer/parser/evaluator (IEEE-754 doubles) |
| [core/src/chat/reference-gate.ts](../../core/src/chat/reference-gate.ts) | 127 | `formatCalcArg` (15 significant digits), reference resolution, output masking |
| [core/src/mcp/mcp_tools/lookup_token.ts](../../core/src/mcp/mcp_tools/lookup_token.ts) | 114 | `TOKENS`, `SWAP_CONTRACTS`, `lookupToken`, `lookup_token` tool |
| [core/src/mcp/mcp_tools/swap_tokens.ts](../../core/src/mcp/mcp_tools/swap_tokens.ts) | 189 | `swap_tokens` builder (quote, approvals, swap calldata) |
| [core/src/policy/tagged-call.ts](../../core/src/policy/tagged-call.ts) | 80 | Interprets `approve` / `exactInputSingle` annotations for policy |
| [core/src/simulator/request-adapter.ts](../../core/src/simulator/request-adapter.ts) | 94 | Adds swap tokens/recipient to simulator state reads |
| [agents/openai-sdk/src/minimal/tools.ts](../../agents/openai-sdk/src/minimal/tools.ts) | 373 | Adapter: queues swap steps, base-unit guard, origin recording |
| [agents/openai-sdk/src/minimal/reviewer.ts](../../agents/openai-sdk/src/minimal/reviewer.ts) | 205 | Reviewer `reference_calculator` / `exactComparison` |
| tests: [core/test/mcp/to-base-units.test.ts](../../core/test/mcp/to-base-units.test.ts) (293), [core/test/unit/tools/swap-tokens.test.ts](../../core/test/unit/tools/swap-tokens.test.ts), [core/test/unit/tools/token-registry.test.ts](../../core/test/unit/tools/token-registry.test.ts), [core/test/mcp/reference-calculator.test.ts](../../core/test/mcp/reference-calculator.test.ts) | — | Offline suites with mock RPC |

## 2. `to_base_units`

Schema ([to_base_units.ts:14-38](../../core/src/mcp/mcp_tools/to_base_units.ts)): `{amount: string (1-1024 chars; decimal string or <Placeholder_NumberN>), asset: string (1-128; "ETH", registered symbol, or ERC-20 address/<Placeholder_Public_addressN>/<ResolvedN>), chainId?: positive int or <Placeholder_NumberN>}`, strict. No model-supplied decimals. Output: `{reference, inputUnit:'token', outputUnit:'base_units', asset:{kind, chainId, decimals, decimalsSource, address?, symbol?, blockNumber?}}` — the integer itself is never returned.

Flow ([to_base_units.ts:67-244](../../core/src/mcp/mcp_tools/to_base_units.ts)), consistent with the conversion doc:

1. Scope from `currentCallHost()` (trusted `_meta`), else the CLI fallback scope. Chain: explicit (resolved through the gate if a reference) else host chain.
2. Asset: `ETH` → 18 decimals native; an address matching a `TOKENS` entry on that chain, or a registered symbol → `decimalsSource: 'local_registry'`; any other address → on-chain `decimals()` read pinned to the current block via the chain's RPC (`config.execution.rpcUrls[chainId]`, 10 s timeout, no retry) after checking `eth_chainId` equals the requested chain; failure → `UPSTREAM_ERROR`, never a guessed 18.
3. Amount: a literal is parsed with `decimalRational`; a reference is expanded recursively (`expandReference`): `to_base_units` origins are rejected (double conversion), `reference_calculator` origins are re-expanded from their saved expression and source references (depth <= 32, <= 128 visited refs, expression <= 4096 chars, expanded <= 16 384), plain stored values must parse as exact decimals. The expanded expression is evaluated with `exactArithmetic`.
4. `rationalToBaseUnits`: multiply by 10^decimals, require an exact integer (`scaled % d == 0`) and `<= 2^256-1`; negative rejected; `decimals` 0..255. Zero allowed.
5. Save: `saveNumberPlaceholder(scope, decimalString)` (vault counter) and `recordOrigin` with `{tool:'to_base_units', input, inputRefs, output:{unit:'base_units', asset}}` (the `asset.address` is replaced by the address *reference* when the model used one). Failures → `RESULT_SAVE_FAILED`. Cancellation checked before saving.

`exactArithmetic` ([exact-arithmetic.ts:44-98](../../core/src/math/exact-arithmetic.ts)): tokens decimal numbers, `+ - * / ^ **`, parentheses, unary sign, <= 512 tokens, <= 16 384 chars, integer powers |p| <= 255, numerator+denominator <= 4096 digits.

Adapter-level rule ([tools.ts:303-306](../../agents/openai-sdk/src/minimal/tools.ts)): a `to_base_units` reference given as `build_txn.value` or `swap_tokens.amountIn` is rejected so a base-unit integer can never be read as a decimal ETH/token amount. `reference_calculator` also refuses any expression containing a `to_base_units` reference ([reference_calculator.ts:151-157](../../core/src/mcp/mcp_tools/reference_calculator.ts)). `build_smart_txn` has no such guard because `parameters` are legitimately atomic units.

## 3. `reference_calculator` (builder) and the reviewer's exact helper

Builder tool: `{expression}`; operands are `<Placeholder_NumberN>` references, raw numeric literals (allowed now: the lexer produces a NUMBER token, [calculator_relational.ts:124-133](../../core/src/mcp/mcp_tools/calculator_relational.ts)) or constants; operators `+ - * / ^` and `> >= < <= == !=` (comparison results 1/0). Evaluation uses doubles; division by zero and non-finite results are rejected. Each reference is fetched through the reference gate (vault), `parseVaultNumber` accepts correctly grouped thousands separators and exponents. The result is stored with `formatCalcArg` (integers exact; non-integers rounded to 15 significant digits, no exponent notation, [reference-gate.ts:44-58](../../core/src/chat/reference-gate.ts)) and returned only as `{reference, expression}`. An origin `{tool:'reference_calculator', input:{expression}, inputRefs}` is recorded so `to_base_units` and the reviewer can re-evaluate the derivation exactly.

Stale-doc warning: older text (and the pre-existing `docs/spec/tools.md` before this update) says raw numbers are rejected; the registry description in [registry.ts](../../core/src/mcp/registry.ts) and the lexer both allow them.

The **reviewer's** `reference_calculator` is a different, in-process tool ([reviewer.ts:163-191](../../agents/openai-sdk/src/minimal/reviewer.ts)): exact rational comparison via `exactComparison`, expands calculator/`to_base_units` provenance, resolves references host-side and returns only `{satisfied}`. See [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md) section 3.3.

## 4. Token registry and `lookup_token`

Registry ([lookup_token.ts:29-44](../../core/src/mcp/mcp_tools/lookup_token.ts)): EIP-55 addresses with decimals, chains `1` (Ethereum mainnet) and `11155111` (Sepolia) only.

| Chain | Tokens |
|---|---|
| 1 | USDC (6), USDT (6), DAI (18), WETH (18), WBTC (8), LINK (18), UNI (18), AAVE (18) |
| 11155111 | WETH `0xfFf9…6B14`, USDC (Circle testnet) `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (6), LINK |

Uniswap V3 deployments (`SWAP_CONTRACTS`): `SWAPROUTER02`, `QUOTERV2`, `UNISWAP_V3_FACTORY` for each of the two chains (addresses in the file, sourced from Uniswap's deployment docs). `lookup_token({symbol, chain_id})` is local data only (no network/DB): a contract key returns `{kind:'contract', symbol, name, chain_id, chain, address, source:'local_registry'}`, a token returns address + decimals, unknown entries throw `ASSET_NOT_FOUND` with a hint not to guess. Checksums are pinned by `token-registry.test.ts`; the Sepolia USDC address was corrected after an insufficient-USDC incident (see [implementation-handover.md](../implementation-handover.md) section 8). The tool's `chain_id` is required; `symbol` is upper-cased.

## 5. `swap_tokens` (Uniswap V3 exact-input, single hop)

### 5.1 Contract

Schema ([swap_tokens.ts:17-24](../../core/src/mcp/mcp_tools/swap_tokens.ts)): `{chainId?, tokenIn: symbol ([A-Za-z0-9]{1,20}; "ETH" = native), tokenOut: symbol, amountIn: decimal string (<=256 chars, regex ^(0|[1-9]\d*)(\.\d+)?$), slippageBps: int 1..500 default 50}`, strict. In chat the adapter forces `chainId` to the locked execution chain; `amountIn` may be a saved reference (resolved by the reference gate before the handler; `swap_tokens` is not in `SELF_RESOLVING_TOOLS`). Output to the adapter: `{steps: ExecutionStep[1..3], quote:{tokenIn, tokenOut, amountIn, quotedAmountOut, minimumAmountOut, slippageBps, poolFee, quoteBlock}}`. The adapter queues the steps privately and returns only `{status:'queued', queuedCount, addedCount, slippageBps}` to the model.

### 5.2 Algorithm ([swap_tokens.ts:60-182](../../core/src/mcp/mcp_tools/swap_tokens.ts))

1. Account and chain from the trusted host runtime (`getAccount(chainId)`; in Autopay mode the matching active Autopay wallet, else the SIWE wallet). Only `eoa` accounts. RPC from `config.execution.rpcUrls[chainId]` else `ASSET_NOT_FOUND`.
2. Reject native-ETH output and identical tokens. ETH input uses WETH's registry address for the pool path and `value = amountIn` on the swap.
3. Amount: excess decimal places rejected, `parseUnits`, `> 0`, `<= uint256`.
4. Deployments (factory/quoter/router) from `SWAP_CONTRACTS`; missing → `ASSET_NOT_FOUND`.
5. RPC client (15 s timeout), verify `getChainId()` equals the requested chain; pin **all** reads (balance/allowance/pool discovery/quote) to one `blockNumber` (the latest at call time).
6. Balance check: native ETH or `balanceOf(owner)` at the pinned block; shortfall → `INSUFFICIENT_FUNDS`. (Gas ETH is not reserved.)
7. For fee tiers `[500, 3000, 10000]`: `getPool`; skip zero pool; `QuoterV2.quoteExactInputSingle` via `simulateContract`; keep the highest `amountOut`. No quote → `UPSTREAM_ERROR`.
8. `amountOutMinimum = quote * (10000 - slippageBps) / 10000` (integer floor); `<= 0` → `INVALID_INPUT`.
9. Approvals: for ERC-20 input and `allowance(owner, router) < amountIn`: if the symbol is `USDT` and allowance > 0, add `approve(router, 0)`; then add `approve(router, amountIn)` (exact amount, tagged `spender_address`, `approval_amount`). Each later step gets `dependsOn: [previous step position]`.
10. Swap step: `SwapRouter02.exactInputSingle({tokenIn, tokenOut, fee, recipient: owner, amountIn, amountOutMinimum, sqrtPriceLimitX96: 0})`, annotation `function_name: exactInputSingle`, `parameter_tags: ['swap_exact_input_single']`, `value` = `amountIn` for ETH input else `"0"`, `dependsOn` the approval when present.

The adapter offsets `dependsOn` by the existing queue length and validates it refers only to earlier steps ([tools.ts:175-185](../../agents/openai-sdk/src/minimal/tools.ts)).

### 5.3 Policy, simulation and review of swaps

- Policy ([tagged-call.ts:27-42](../../core/src/policy/tagged-call.ts)): a step with `exactInputSingle`, the exact tuple type string and the single tag `swap_exact_input_single` is decoded from calldata: recipient (from the tuple) is checked against blocked recipients; token-in and `amountIn` count as outgoing token spending (native input counted once as ETH, `value` must equal `amountIn`). `approve(spender, amount)` with `spender_address,approval_amount` tags is checked against per-transaction caps but not counted as transferred tokens; `approve(…, 0)` (revocation/reset) is not spending.
- Simulator: tokens in the tuple and the recipient are added to state reads ([request-adapter.ts:48-56](../../core/src/simulator/request-adapter.ts)).
- Reviewer sees per-item `swap` facts (`tokenIn`, `tokenOut`, `quotedAmountOut`, `minimumAmountOut`, `slippageBps`, stage, `dependsOn`) and is told approvals/USDT reset are prerequisites ([reviewer.ts:19](../../agents/openai-sdk/src/minimal/reviewer.ts)).
- Execution: dependent steps wait until the prerequisite is confirmed (backend claim/authorize checks; shared frontend runner); descendants of a rejected/failed approval are skipped ([execution.md](execution.md)).
- Min output and calldata are **fixed after review**; there is no automatic re-quote after the approval confirms, so a market move causes on-chain/preflight failure rather than a fresh quote.

### 5.4 Supported / unsupported

Supported: ETH → registered ERC-20, ERC-20 → ERC-20 (both registered), single hop, fee tiers 0.05/0.3/1 %, chains 1 and 11155111, EOA wallets, wallet and Autopay modes. Unsupported (explicit errors): native ETH output, multi-hop paths, other chains/tokens, smart-contract accounts, user-supplied token addresses, deadlines (see issues).

## 6. Configuration

| Knob | Where | Default | Purpose |
|---|---|---|---|
| `RPC_URL_<chainId>` (read as `config.execution.rpcUrls`) | core `.env` | none | RPC for swap quoting and on-chain decimals; no URL means swaps/custom-token conversion unavailable on that chain |
| `slippageBps` | tool argument | 50 (min 1, max 500) | Chosen by the builder from the user request; only the 1..500 bound is enforced in code |
| RPC timeouts | constants | swap client 15 000 ms; decimals read 10 000 ms, no retry | |
| `MCP_ALLOWED_TOOLS` / `DEFAULT_TOOLS` | agents `.env` / [tools.ts:11-15](../../agents/openai-sdk/src/minimal/tools.ts) | includes `swap_tokens`, `to_base_units`, `lookup_token`, `reference_calculator` | Tool visibility to the builder |
| Max steps per swap build | constant | 3 ([tools.ts:171](../../agents/openai-sdk/src/minimal/tools.ts)) | USDT reset + approve + swap |
| `EXECUTION_TICKET_TTL_MS` | core | 900 000 | Window in which the fixed quote/minimum output may be published |
| Arithmetic limits | constants | see section 2 | |

## 7. Data flow summary

```mermaid
flowchart LR
  U[User text] --> FW[Firewall: numbers/addresses to placeholders, values in vault]
  FW --> LLM[Builder LLM: placeholders only]
  LLM -->|to_base_units amount asset| TB[to_base_units, vault read, exact BigInt]
  TB -->|new Number ref + public unit evidence| LLM
  LLM -->|swap_tokens tokenIn tokenOut amountIn ref| GATE[Reference gate resolves amountIn]
  GATE --> SW[swap_tokens: RPC quote at pinned block]
  SW -->|private steps + quote| Q[Host queue]
  Q -->|queuedCount, slippageBps| LLM
  Q --> SIM[Policy + fork simulation] --> REV[Reviewer LLM: quote qty, slippage, gas]
```

## 8. Data the LLM provider receives for these tools

| Tool | Request arguments the model writes (go to the provider as tool calls) | Result the model receives |
|---|---|---|
| `to_base_units` | `amount` (placeholder or literal), `asset` (symbol/placeholder), optional chain | `reference` placeholder, `inputUnit`, `outputUnit`, `asset{kind, chainId, decimals, decimalsSource, address (registry/on-chain public token address; masked to a placeholder if it is a known vault value), symbol, blockNumber}`; never the integer |
| `reference_calculator` | expression with placeholders/literals | `{reference, expression}` |
| `lookup_token` | symbol, chain id | public token/router/quoter/factory address, decimals, chain name |
| `swap_tokens` | `tokenIn`, `tokenOut`, `amountIn` placeholder or literal, `slippageBps` | `{status, queuedCount, addedCount, slippageBps}`; quote, calldata, approvals stay host-side |
| Reviewer (swap items) | — | `quotedAmountOut`, `minimumAmountOut` (real decimal quantities), symbols, slippage, gas wei |

Real wallet addresses, recipients and user amounts do not reach the provider through these tools; real chain id, public token symbols/addresses, quote quantities and gas figures do. External services contacted (not the LLM provider): the configured chain RPC receives the owner address, token/pool addresses and the amount (as calldata/`eth_call`); CoinGecko/Etherscan are not used by these tools.

## 9. Known issues / limitations / pending work

1. **No swap deadline and no price-sanity check.** `exactInputSingle` is built with `sqrtPriceLimitX96: 0` and no deadline ([swap_tokens.ts:164](../../core/src/mcp/mcp_tools/swap_tokens.ts)); `amountOutMinimum` is derived from the quote of the same pinned block ([swap_tokens.ts:140](../../core/src/mcp/mcp_tools/swap_tokens.ts)). A pool whose price is already manipulated/illiquid produces a self-consistent but bad quote; a signed transaction can be mined later at the fixed minimum. The only bound is the 5 % slippage cap, which the **builder LLM chooses** (user-stated tolerance is not structurally captured; the reviewer only sees the chosen value).
2. **Fixed quote after review** (handover section 16): no `continue_swap` / re-quote after approval; delay between review, approval confirmation and swap can fail the swap or leave an exact approval granted without the swap ([swap_tokens.ts:152-158](../../core/src/mcp/mcp_tools/swap_tokens.ts)). A rejected/failed swap leaves the approval in place (revocable in the Permissions panel).
3. **Zero-reset only for `USDT`.** The zero-allowance reset is keyed on the symbol string ([swap_tokens.ts:156](../../core/src/mcp/mcp_tools/swap_tokens.ts)); other tokens with non-standard `approve` are not handled.
4. **On-chain decimals trust.** `to_base_units` accepts any ERC-20 address and takes `decimals()` from the contract at the current block ([to_base_units.ts:125-153](../../core/src/mcp/mcp_tools/to_base_units.ts)); a malicious or proxy token can report arbitrary decimals (0..255) and mis-scale amounts. Only registry tokens are verified by constants. The result is recorded as `decimalsSource: 'onchain'` and shown to the reviewer, which has no instruction to treat it as lower trust.
5. **Annotations are model assertions.** Policy reads recipients/amounts only from tags the builder supplies ([call-annotations.ts:4-5](../../core/src/domain/call-annotations.ts): free-form tag names; [tagged-call.ts:17](../../core/src/policy/tagged-call.ts): "trust role assertions"); mislabelled or omitted tags produce `not_evaluated`, which is not a pass (handover section 16). A builder can therefore reduce policy coverage of an arbitrary contract call; only the reviewer's name-based reading and per-chain/allow policies remain.
6. **Float calculator feeds decimal fields.** Calculator results are 15-significant-digit doubles ([reference-gate.ts:44-58](../../core/src/chat/reference-gate.ts)) and may be used as `build_txn.value` / `swap_tokens.amountIn` (only `to_base_units` results are blocked there). Results needing >18 decimals fail the builder regex; rounding errors beyond 15 digits are possible. Latest-commit notes in git history report unresolved decimal handling in the calculator path; the `to_base_units` path is exact (handover section 10 "Done").
7. **Registry is small and static.** Two chains, 8 + 3 tokens; "convert" vs "swap" vs token-name interpretation is entirely LLM-driven (handover P2 "wording consistency", reported); `lookup_token` returns `ASSET_NOT_FOUND` rather than discovering tokens.
8. **Swap + pay with an output-dependent amount** is not supported: simulated quotes are estimates and the builder is told to ask the user for the actual amount (WORKFLOW_INSTRUCTIONS, [agent.ts:282](../../agents/openai-sdk/src/minimal/agent.ts)); there is no receipt-to-proceeds adapter (handover "Later").
9. **Native ETH output, multi-hop, other DEXs, smart-account wallets** unsupported by design.
10. **Balance check ignores gas** and is at a pinned block that can differ from execution time ([swap_tokens.ts:110-120](../../core/src/mcp/mcp_tools/swap_tokens.ts)).
11. **Quoter and router addresses are hard-coded constants** ([lookup_token.ts:46-53](../../core/src/mcp/mcp_tools/lookup_token.ts)); correctness depends on source review of that file, not runtime verification.
12. **`build_txn`/`build_smart_txn` log amounts.** `console.error` prints the decimal ETH amount and resulting wei for each build to the MCP child's stderr ([build_txn.ts:89](../../core/src/mcp/mcp_tools/build_txn.ts), [build_smart_txn.ts:148](../../core/src/mcp/mcp_tools/build_smart_txn.ts)).
13. **Conversion provenance coverage.** Calculator results saved before provenance recording, or numbers read by tools that do not record an origin, cannot be exactly re-derived and fall back to their stored (possibly rounded) text ([to_base_units.ts:160-190, 223](../../core/src/mcp/mcp_tools/to_base_units.ts)); live custom-token RPC behavior is only tested with mocks ([docs/exact-amount-conversion.md](../exact-amount-conversion.md)).
