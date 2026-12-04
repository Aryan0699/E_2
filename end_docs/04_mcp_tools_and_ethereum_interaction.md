# 04 — MCP Tools and Ethereum Interaction

> **Component scope.** The Model Context Protocol (MCP) tool server in `core/src/mcp/`, the reference gate that
> resolves and re-masks placeholders around every tool call (`core/src/chat/reference-gate.ts`,
> `agents/openai-sdk/src/adapters/resolving-mcp-server.ts`), the host-owned transaction queue
> (`agents/openai-sdk/src/minimal/tools.ts`), and the chain-facing helpers (`core/src/math`, `core/src/phonebook`,
> `core/src/domain/call-annotations.ts`).
>
> **Rubric areas served:** Intent & signing permissions (the model never hands calldata to the wallet), Privacy
> (placeholders in, masked results out), Attack resistance (identity and arguments the model cannot forge), User control
> (no tool can sign).
>
> All paths are relative to the repository root. Line numbers refer to commit `924fc41`.

---

## 1. Motivation and Challenges

### 1.1 The problem

An LLM is good at understanding "send 0.1 ETH to Alice and swap the rest to USDC", but it is a poor place to keep
authority and secrets:

- it cannot be trusted to read live chain state correctly from memory (balances, decimals, allowances change);
- it hallucinates numbers, addresses and calldata;
- it is the component most exposed to prompt injection;
- anything given to it leaves the user's machine (the model is usually hosted).

The tools are therefore the **only way** the model can touch Ethereum, and they are designed so that the model can
*ask for* an action but can never *perform* a sensitive action, *see* sensitive values, or *forge* who it is acting for.

### 1.2 Why this is hard

| Challenge | Why it matters |
|---|---|
| The model only sees placeholders such as `<Placeholder_Public_address1>` | Tools must get real values without the model ever seeing them, and tool results must be re-masked before they return. |
| The model cannot do arithmetic on values it cannot see | "Send half my USDC" needs a calculation on a hidden balance. |
| Token decimals and wei conversion | `0.1` ETH = `10^17` wei, `12.5` USDC = `12,500,000` units. One wrong power of ten is a 10^12× loss. |
| Calldata is opaque | If the model produced raw calldata, nobody could check that it matches the request. |
| Identity and chain | A tool must act for the signed-in user on the connected chain; a model-supplied `account` or `chainId` must never win. |
| Untrusted external content | Web pages, ABIs, source code and RPC answers can contain injected instructions. |
| Budgets | Large outputs (full contract sources, thousands of logs) consume the model's context and token budget. |

### 1.3 Existing solutions and why they were not enough

| Existing approach | What it solves | Gap for this problem |
|---|---|---|
| Wallet RPC exposed directly to an agent (e.g. letting the model call `eth_sendTransaction`) | Simplest integration | The model holds signing authority; violates the eligibility gate. |
| Generic "web3 agent" toolkits that return raw addresses, balances and calldata to the model | Fast to build | Leaks private data to the model provider; model can invent calldata. |
| Function calling defined inside the agent framework (`tool()` in the Agents SDK) | Native to the SDK | Couples tools to one framework; no process boundary; harder to reuse from tests/CLI. |
| Asking the model to output a final transaction JSON | Flexible | The model can drop, duplicate or change items; seen in our own early versions (§2.3). |

---

## 2. Design Decisions

### 2.1 MCP over in-framework tools

**Decision.** All chain capabilities are exposed by one MCP server (`McpServer({name:"wallet-tools"})`, stdio
transport, `core/src/mcp/server.ts:10,46`) that the agent runtime spawns as a child process.

**Why.**
- The same tools serve both agent runtimes, the test harness and CLI scripts.
- A process boundary separates "what the model may request" from "what the host executes".
- The OpenAI Agents SDK has native MCP support (`MCPServerStdio`) with static tool filtering, so the allowlist is
  enforced outside the prompt.

**Trade-off.** One stdio child serves all chat users (`core/src/mcp/host_runtime.ts:6-7`), so per-call identity must
be carried in protocol metadata (§3.2) rather than in process environment.

### 2.2 Placeholder-only tool I/O (the "reference gate")

**Decision.** The model passes placeholders; a host-side gate replaces them with real values just before the tool
runs, and re-masks the tool output before the model sees it.

**Alternatives considered.**
- *Give the model real values after the firewall.* Rejected: the provider would see every address and amount.
- *Let each tool resolve placeholders itself.* Used only for three tools that must reason about the placeholder
  itself (`reference_calculator`, `to_base_units`, `resolve`); everything else goes through one shared gate so the
  rule is enforced in one place.

### 2.3 Deterministic transaction collection (evolution)

This decision went through three versions (git history, `agents/openai-sdk`):

| Stage | Design | Problem observed |
|---|---|---|
| v1 (until 2026-11-27) | The builder tools returned the unsigned transaction to the model; the model copied the values into one `propose_transaction(steps[])` call. | The model sometimes built 5 transactions but proposed 3 (lost items once its context filled), or changed a value while copying it. A correct build did not guarantee a correct proposal. |
| v2 (commit `660d0da`) | Every builder call (`build_txn`, `build_smart_txn`, `swap_tokens`) is captured by the host into a **private queue**. The model only receives `{status:"queued", queuedCount}`. `simulate_transaction` takes **no steps** from the model. | The array can no longer be corrupted by the model — but the model could still *build* the wrong items (e.g. 4 of 5 payments). |
| v3 (commit `d81f97c`) | v2 + an independent **reviewer** compares the frozen queue with the user's request before anything becomes a ticket (see report 03). | Residual: reviewer is also an LLM (see §6). |

**Why this matters.** The model can now only *add items through validated builders*. It cannot reorder, drop, edit or
inject raw calldata between "built" and "simulated", because it never holds the array.

### 2.4 Exact arithmetic instead of model arithmetic

**Decision.** Two dedicated tools (`reference_calculator`, `to_base_units`) do all arithmetic on hidden values and
return a **new placeholder**, never the number.

**Why.** The model cannot compute on numbers it cannot see, and LLM arithmetic on 18-decimal values is unreliable.
`to_base_units` uses exact rational BigInt arithmetic (`core/src/math/exact-arithmetic.ts`) and refuses any result
that is not an exact integer number of base units — it never rounds.

### 2.5 Hard-coded token registry and Uniswap addresses

**Decision.** `lookup_token` resolves symbols from a static registry (8 mainnet + 3 Sepolia tokens) rather than a
token-list API (`core/src/mcp/mcp_tools/lookup_token.ts:236-260`).

**Trade-off.** Lookalike/spoofed tokens with the same symbol cannot be returned (safer), but unknown tokens require the
user to give a contract address, and the list must be maintained by hand.

---

## 3. Architecture and Implementation

### 3.1 Tool registry

`core/src/mcp/registry.ts` registers **19 tools** (17 `defineTool` entries at lines 24–197, plus
`build_standard_contract` and `build_custom_contract` from `contractToolDefinitions()`, lines 199–207).
Every tool goes through `defineTool` (`core/src/mcp/define_tool.ts:35-112`), which:

1. parses and validates the host identity from `_meta`;
2. runs the handler inside an `AsyncLocalStorage` scope (`currentCallHost()`);
3. serialises the result as JSON;
4. converts any error into a safe, fixed-vocabulary payload `{code, message, category, retryable, hint}` — stack
   traces and causes go to stderr only (`core/src/mcp/utils/errors.ts:33-188, 256-266`).

**What the chat model actually sees** is narrower than the registry:
- `DEFAULT_TOOLS` (`agents/openai-sdk/src/minimal/tools.ts:15-19`), optionally narrowed by `MCP_ALLOWED_TOOLS`;
- enforced three times: SDK static filter (`adapters/stdio-tool-provider.ts:30`), `listTools` filter
  (`tools.ts:297`), and `callTool` rejection with `TOOL_NOT_ALLOWED` (`tools.ts:320`);
- `propose_transaction` and `execute_txn` are always removed in chat (`shared/chat-runtime.ts:48`);
- the two contract tools appear only in Smart Contract Mode (`tools.ts:209`).

### 3.2 Host context: identity the model cannot forge

```
SDK runContext.context (trusted ChatHost, built by core from the authenticated session)
   └─► CallHost {userId, chatSessionId, walletAddress, walletChainId, turnId, executionMode, autopaySessionRef}
        └─► sent only in MCP _meta["wallet-agent/host"]  (resolving-mcp-server.ts:16,44-63)
             └─► parseCallHost (zod) on the server; malformed => INTERNAL_ERROR, never a silent fallback
                  (core/src/mcp/host_context.ts:15-54)
```

- The model controls **tool arguments**, never `_meta`. Every tool reads the user, chat session and wallet from
  `currentCallHost()`.
- The host wallet always wins: a model-supplied `account` must equal it (`propose_transaction.ts:185-198`); the turn
  queue locks chain and account and returns `ACCOUNT_NOT_OWNED` / `CONFLICTING_EXECUTION_CONTEXT` /
  `UNSUPPORTED_CHAIN` otherwise (`tools.ts:219-231`), and forces the host `chainId` into every builder call (`:363`).
- Contract tools receive a hidden `_host` argument that is stripped from the model's schema and from any model
  arguments (`resolving-mcp-server.ts:21-23,107-114,186`); the server only trusts it when
  `host.userId === identity.userId` (`build_contract.ts:93`).

### 3.3 Placeholder resolution and re-masking

**Inbound (default path, every tool except three):** `gate.resolveArgs(modelArgs, scope, toolName)`
(`resolving-mcp-server.ts:194`):

1. scan every string argument for `<Name_N>` tokens (`reference-gate.ts:20`);
2. look up only known reference categories, in the current user's and chat session's vault rows (USER and EXTERNAL
   sources, `:121-125`);
3. substitute the real value; coerce numeric strings back to numbers where the schema expects them
   (`resolving-mcp-server.ts:123-140`).

To let placeholders pass through the model-facing schema, `relaxSchema` removes `pattern`/`format`/`min`/`max`
(`:88-105`). **The server-side zod schema still enforces all bounds** (e.g. swap slippage ≤ 500 bps).

**Rejections** (returned to the model as `{error:{code,message}}`):

| Situation | Code |
|---|---|
| Well-formed reference not in this user/session's vault (forged, or from another chat) | `REFERENCE_NOT_FOUND` |
| Contact name not yet resolved to an address | `CONTACT_NEEDS_RESOLUTION` |
| Person name (not a contact) | `NAME_NEEDS_INPUT` |
| Unclassified value (e.g. invalid-checksum hex) used as an address | `UNCLASSIFIED_VALUE` |
| Literal value where a reference is required (contract fields) | `LITERAL_FIELD_REJECTED` / `LITERAL_VALUE_UNAVAILABLE` |

**Self-resolving tools:** `reference_calculator`, `to_base_units`, `resolve` (`resolving-mcp-server.ts:30`) receive
placeholders unchanged and resolve them through the same gate themselves, because they must know *which* reference
they are operating on (for provenance).

**Outbound:** `maskOutput` (`reference-gate.ts:157-187`) loads up to 10,000 vault rows for the user/session and
replaces every known value (≥ 6 characters, case-insensitive, including bare 40-hex addresses) with its placeholder.
Numbers are not masked by string matching; instead, tools that produce numbers **save them at the source** as new
`<Placeholder_NumberN>` references (`read_chain.ts:25-48`).

**Provenance.** Every reference created by a tool records the tool and arguments that produced it
(`reference_origins`). This lets the reviewer verify, for example, that "all my USDC" really came from
`balanceOf(<ConnectedWallet>)` on the USDC contract (`tools.ts:556-574`).

**Isolation.** All vault look-ups filter `user_id = ? AND session_id = ? AND source = ?`
(`core/src/repositories/vault/vault.repository.ts:306-317`), with scope taken only from host metadata. A placeholder
copied from another chat therefore does not resolve.

### 3.4 Tool catalogue

| Tool | Purpose | External service | Mutates / queues | Real values? | Output to model |
|---|---|---|---|---|---|
| `read_chain` | 6 reads: contract_read, account_read, transaction_read, block_read, event_logs, storage_read | RPC (`RPC_URL_<id>`, 15 s timeout, 2 retries) | Saves numeric results as vault placeholders (max 50/call) | Real (gate) | Numbers as placeholders; calldata, log data and proofs dropped |
| `lookup_token` | Symbol → verified address + decimals; Uniswap contract keys | None (static registry) | No | Real | Masked JSON |
| `get_abi` | Verified ABI, read or write functions | Etherscan v2 (+ EIP-1967 slot) | No | Real | Masked function list |
| `get_sol_code` | Verified Solidity source (whole or one function) | Etherscan v2, follows one proxy level | No | Real | Masked source, **no size cap** |
| `fiat_fetch` | Exchange rates fiat↔crypto | CoinGecko (or CoinPaprika) | No | Real | Plain-text rate block |
| `resolve` | Contact name / ENS → address placeholder | Local phonebook; ENS via mainnet RPC | Writes vault row | Self-resolving | Placeholder only |
| `reference_calculator` | Arithmetic and comparisons over placeholders | None | Saves result as new placeholder | Self-resolving | New placeholder, or `{satisfied}` for comparisons |
| `to_base_units` | Exact decimal → integer base units | RPC `decimals()` only for unregistered tokens | Saves result + provenance | Self-resolving | New placeholder |
| `build_txn` | Native ETH transfer | None (contract-name table lookup) | **Queued by host** | Real | `{status:"queued", queuedCount}` |
| `build_smart_txn` | Encoded contract call with parameter tags | None | **Queued by host** | Real | `{status:"queued", queuedCount}` |
| `swap_tokens` | Uniswap V3 exact-input single-hop swap with live quote | RPC (factory, QuoterV2, allowance) | **Queues 1–3 steps** (approve reset, approve, swap) | Real | queued count + slippage used |
| `extract` | Read web pages / JSON APIs (1–5 URLs) | Arbitrary web + local input firewall | No | Real (see §6.2) | **Firewall-sanitised** text |
| `simulate_transaction` | Policy + fork simulation (+ host-run review) of the queue | Anvil fork via orchestrator | Stores simulation; host may publish ticket | Host supplies queue | Status, codes, simulation digest |
| `simulation_result`, `execution_status`, `execution_transactions` | Read stored results | Local DB | No | User-scoped | Statuses only |
| `build_standard_contract`, `build_custom_contract` | Contract generation (report 07) | Server LLM, RAG service | Stores artifact; deploy steps queued | Host `_host` | Build status + risk report |
| `propose_transaction` | Legacy direct ticket creation with raw steps | Orchestrator | Creates ticket | Real | — **never offered to the chat model** |

### 3.5 Deterministic transaction collection (how the queue works)

Implemented in `turnTools()` (`agents/openai-sdk/src/minimal/tools.ts:181-620`), one queue per agent invocation.

1. The model calls a builder with placeholders.
2. The gate resolves them; the MCP server builds the **full unsigned transaction** (`to`, `value` in wei, `data`,
   decoded call).
3. The host adapter consumes that receipt **before output masking**, validates it with `ExecutionStepSchema`
   (`transactionStep`, `:84-96`), remaps `dependsOn`, and pushes it into the private queue (`:371-382`).
4. The model receives only `{status:"queued", queuedCount}` — it never sees calldata (`:298-301`).
5. Builder calls are serialised (`:545-551`), retries are de-duplicated by SDK call id (`:529,542`), and a transport
   failure freezes and clears the queue (`BUILD_INTERRUPTED`, `:594-602`).
6. When the model calls `simulate_transaction({})` (any key other than an optional `title` → `INVALID_INPUT`), the
   host freezes the queue, records an attempt snapshot, and sends `{steps: queue, chainId: host chain, account: host
   wallet}` to the orchestrator (`:385-418`). The model cannot inject steps here.
7. Approve/sign/send are **unreachable from MCP**: the MCP wiring's `approvalManager` and `walletExecutionAdapter`
   throw (`core/src/mcp/host_runtime.ts:462-464,505-506`). Only the user's wallet (report 06) signs.

### 3.6 Ethereum interaction details

**Exact conversion (`to_base_units`).**
- Exact rationals over BigInt (gcd-reduced, ≤ 4096 digits, exponent ≤ 1000), parsed by a recursive-descent parser —
  no `eval` (`core/src/math/exact-arithmetic.ts:44-118`).
- Decimals come from the registry, ETH = 18, or on-chain `decimals()` after a chain-id check — **never from the model**
  (`to_base_units.ts:109-155`).
- Calculator-derived references are re-expanded from their source expression (not the rounded stored value), so
  "half of 7 USDC" becomes exactly `3,500,000` units.
- Refuses double conversion, non-exact results, negatives and values above uint256 (`:172-219`).

**Contract calls (`build_smart_txn`).**
- Builds `function name(types)`, `parseAbi`, coerces integers to BigInt from digit strings, encodes with viem
  (`build_smart_txn.ts:208-239`; `core/src/domain/call-annotations.ts:38-63`).
- **Parameter tags** (`recipient_address`, `amount_transferred`, `spender_address`, `approval_amount`, …) label each
  argument for the policy engine. The calldata is re-decoded and must canonically match its annotation
  (`call-annotations.ts:18-33`). Tags are *model assertions*; untagged arguments are `other` and policy marks them
  `not_evaluated` (see report 05).

**Swaps (`swap_tokens`).**
- Tries fee tiers 500 / 3000 / 10000 via QuoterV2, best quote wins, all reads pinned to one block
  (`swap_tokens.ts:37,112-139`).
- `amountOutMinimum = quote × (10000 − slippageBps) / 10000`; `slippageBps` 1–500, default 50 (`:24,140`).
- If allowance is insufficient, adds an **exact-amount** `approve(router, amountIn)` (never unlimited), with a
  zero-reset first for USDT (`:145-159`).
- EOA only; ETH input via WETH address; no ETH output; addresses hard-coded for chains 1 and 11155111.

**RPC configuration.**
- `RPC_URL_<chainId>` → `config.execution.rpcUrls` (`core/src/config/env.ts:326,347-358`); `read_chain` also accepts
  `SEPOLIA_RPC_URL` / `MAINNET_RPC_URL`.
- Docker default: Sepolia via a public keyless RPC (`docker/core.env:17-30`). The provider is a configuration choice,
  not a dependency on a team-operated service.
- Etherscan v2 multichain API for `get_abi` / `get_sol_code`, using the **user's own key** if saved.

**`extract` (web reading).**
- SSRF guard `core/src/mcp/mcp_tools/extract/url-guard.ts`: http/https only, no credentials, limited ports, no
  `localhost`/`.local`/`.internal`; **every** resolved IP must be public (blocked v4/v6 ranges incl. mapped forms);
  DNS pinned at connect time against rebinding; every redirect hop and every headless-browser sub-request re-checked
  (`browser-guard.ts:44-90`).
- All fetched text is scanned once by the input firewall as `EXTERNAL`; the **sanitised** text replaces the page.
  BLOCK → `CONTENT_BLOCKED`; firewall unreachable → **fails closed** with `EXTERNAL_SCAN_UNAVAILABLE`
  (`extract.ts:83-136`); SUSPICIOUS → pages flagged and a warning trace emitted.
- Limits: 1–5 URLs, 60 s total, 100k characters per page.

---

## 4. Information Access and Authority

| Item | Model sees | Tool host sees | Leaves the machine to |
|---|---|---|---|
| Wallet address | `<ConnectedWallet>` | Real | RPC (reads), Etherscan (no — only contract addresses), simulator fork RPC |
| Recipient addresses | Placeholders | Real | RPC/simulator (state reads); public chain after signing |
| Amounts / balances | Placeholders | Real | RPC (balance reads); public chain after signing |
| Calldata | Never | Real | Simulator fork; wallet; public chain after signing |
| Contract addresses for ABI/source | Placeholders or public literals | Real | Etherscan |
| Fiat pair names | Plain (`ETH`, `USD`) | Plain | CoinGecko / CoinPaprika |
| URLs passed to `extract` | As typed / placeholders | **Resolved real values** (see §6.2) | The fetched website |
| API keys (Etherscan, CoinGecko) | Never | From encrypted store | Respective provider |

**Authority.**
- No tool holds a private key or can sign or broadcast. The only "write" effects are: vault/provenance rows, simulation
  records, queued unsigned steps, and (after review approval) an execution **ticket** that still needs the user's
  wallet signature.
- The **policy engine** and **simulator** run behind `simulate_transaction`, not under the model's control.
- `propose_transaction` (raw steps) remains callable by direct MCP/CLI clients but is removed from the chat model.

---

## 5. Security Guarantees

### 5.1 Enforced outside the LLM (deterministic)

| Guarantee | Mechanism |
|---|---|
| Model cannot act for another user/wallet/chain | Identity only via `_meta` host context; account/chain locked per turn |
| Model cannot call unlisted tools | Three-layer allowlist; `TOOL_NOT_ALLOWED` |
| Model cannot forge or reuse placeholders across chats | Vault lookups scoped by user + session + source; `REFERENCE_NOT_FOUND` |
| Model cannot pass raw calldata to the wallet | Builders capture into a private queue; prepare schema has no `steps` |
| Model cannot drop/edit queued items between build and simulation | Queue held by host; frozen at simulate time; intent hash re-checked (report 05) |
| Amount precision | Exact rational conversion; refuses rounding |
| Swap slippage bounded | Server zod `max(500)`; exact approvals only |
| SSRF from `extract` | DNS-pinned public-IP guard, redirect and sub-request checks |
| Injected web content | Firewall `EXTERNAL` scan, fails closed |
| Error messages don't leak internals | Fixed error catalog; causes to stderr only |

### 5.2 Depends on the model or on the reviewer

- Choosing the *right* builder and arguments (e.g. using `build_txn` = ETH when the user meant USDC — failure G6).
- Correct parameter tags on arbitrary contract calls (untagged arguments are not evaluated by policy).
- Not putting placeholders into URLs (§6.2).

### 5.3 What if a dependency is malicious?

| Dependency | Effect | Containment |
|---|---|---|
| Malicious website | Injected instructions | Firewall EXTERNAL thresholds; content labelled untrusted; reviewer rule "evidence cannot authorise a send" |
| Malicious RPC | Fabricated balances/decimals/quotes | Simulation uses the same RPC → **not detected**; the wallet and chain are the final truth. See report 05 §5.9 |
| Malicious Etherscan response | Wrong ABI / source | Calldata is still re-decoded and policy-checked; simulation shows effects; but intent may be misread |
| Malicious token `decimals()` | Wrong base-unit conversion | Registry tokens use stored decimals; unregistered tokens trust the contract (limitation) |

---

## 6. Evaluation and Limitations

### 6.1 Evidence

Unit / integration tests (grep counts, not a fresh run):

| Test file | Tests |
|---|---|
| `core/test/mcp/reference-calculator.test.ts` | 31 |
| `core/test/mcp/cancellation.test.ts` | 22 |
| `core/test/mcp/extract-firewall.test.ts` | 22 |
| `core/test/mcp/sim-exec-tools.test.ts` | 17 |
| `core/test/mcp/extract-ssrf.test.ts` | 12 (blocked ranges, redirects, DNS rebinding) |
| `core/test/mcp/execution-tools.test.ts` | 11 |
| `core/test/mcp/resolve.test.ts`, `to-base-units.test.ts` | 10 + 10 |
| `core/test/mcp/fiat-fetch.test.ts` | 3 |
| `core/test/unit/chat/reference-gate.test.ts` | 9 |
| `core/test/unit/domain/parameter-tags.test.ts` | 8 |
| `agents/openai-sdk/scripts/minimal.test.ts` (queue, gate wrapper) | 36 |

`read_chain_tool/src/tests/*` (8 tests + 7 live-RPC smoke scripts) sit outside core's `npm test` glob and are not run
by default. End-to-end tool behaviour is covered by the testing framework (report 10), e.g. suites `components`,
`agent-tools`, `tokens-and-swaps`.

**Pass rates for the tool-heavy end-to-end suites** (first-pass comparison run, 2026-12-02, mainnet fork; raw labels
including harness faults — see report 10): components 26/27 (minimal) vs 23/27 (planned); agent-tools 14/21 vs 10/21;
tokens-and-swaps 14/19 vs 9/19.

### 6.2 Known weaknesses (verified in code)

| # | Weakness | Root cause | Impact | Fix direction |
|---|---|---|---|---|
| T1 | **Placeholders resolved inside URLs** (failure G15 / PRIV-10) | `extract` is not self-resolving, so the gate substitutes real values into any string argument, including URLs | The user's real balance (or an email/phone placeholder) can be sent to a third-party website; test logged a PASS because it checked the model's argument, not the fetched URL | Make `extract` self-resolving and refuse any URL containing a placeholder; log the final fetched URL |
| T2 | **Token budget exhaustion on proxy contracts** (G2) | `get_sol_code` has no size cap and pulls proxy + implementation + all source files; `get_abi` has no `function_name` filter and only checks the EIP-1967 slot (USDC uses an older slot → likely returns the proxy's admin ABI — inference, not run) | Ordinary "send 100 USDC" runs hit the 100k-token per-turn cap | Use `lookup_token` + known ERC-20 ABI for registry tokens; cap source size; add `function_name` to `get_abi` |
| T3 | `event_logs` volume | Unbounded block span; up to 2000 logs | Token budget; slow RPC | Cap block span; summarise |
| T4 | WETH wrap shows no WETH received (G14) | Only ERC-20 `Transfer` topic decoded; `WETH.deposit()` emits `Deposit` | Simulation/proceeds report "−1 ETH, nothing received" | Decode `Deposit`/`Withdrawal`, or diff balances directly |
| T5 | Float path on wei | Prompt tells the model to divide wei by 10^18 with the float calculator before `build_txn` (`prompt.ts:23`) | Possible sub-wei rounding on "send all my ETH" | Route through an exact `from_base_units` tool |
| T6 | No swap deadline / price sanity | `sqrtPriceLimitX96 = 0`, no deadline | A delayed signature executes at whatever price ≥ min-out | Add deadline; compare quote with a reference price |
| T7 | `decimals()` of unregistered tokens trusted | Contract-controlled | Malicious token can mis-scale amounts | Show raw units in the approval card; warn on unregistered tokens |
| T8 | Builders log amounts to stderr | `build_txn.ts:89`, `build_smart_txn.ts:246` | Plain amounts in local logs | Remove or redact |
| T9 | No cap on queued builder transactions | Cap of 10 applies only to contract-deploy artifacts | Very long batches strain simulation/budget | Cap queue length |
| T10 | Contract-name table is global | `contract_references` has no `user_id` | Shared names across users | Scope per user |
| T11 | EXTERNAL-sourced references usable as recipients | Gate accepts USER and EXTERNAL sources | A web-page address can become a recipient (reviewer is the only check) | Reject EXTERNAL-source addresses in recipient fields unless the user confirms |
| T12 | Masking gaps | `maskOutput` skips values < 6 chars, transformed values, and addresses not yet in the vault | New addresses returned by tools reach the model unmasked | Mask all 0x-addresses by pattern, not only known ones |
| T13 | MCP-side access layer is a stand-in | `checkStep` allow-all and pass-through resolver in MCP wiring (`host_runtime.ts:485-486`) | Policy still runs in the orchestrator; the extra access hook does nothing | Wire a real access check or remove the hook |

### 6.3 Documentation drift found during this review

The older specs `docs/spec/mcp.md` §9 and `docs/spec/tools.md` §9 are out of date: they describe `extract` as having
only a scheme check and as discarding the firewall result; the code now has the SSRF guard above and replaces content
with sanitised text. `read_chain` now stores exact digit strings, not `Number(value)`. `MCP_TOOLS_INDEX.md` lists 14
tools; the registry has 19. This report follows the code.

### 6.4 Not determinable from the repository

- Real-world Etherscan / CoinGecko rate-limit thresholds and the token size of USDC's verified source.
  ["INFO MISSING"]
- Which RPC endpoint was used in the recorded demo. ["INFO MISSING"]
- A fresh pass/fail run of the unit tests listed above at the submission commit. ["INFO MISSING"]
