# `swap_tokens` (Uniswap V3, v1)

`swap_tokens` is a single high-level MCP tool. The model supplies only `tokenIn`, `tokenOut`, `amountIn`, and optional `slippageBps`; trusted wallet identity, chain, token registry, deployment addresses, and RPC configuration come from the host.

## Flow

1. Validate the input symbols, amount precision, and slippage bound.
2. Resolve both assets from the local token registry. `ETH` input is represented as the chain's registered `WETH` address in Uniswap calldata and sent as `msg.value`.
3. Verify the configured RPC's chain ID and pin balance, pool, allowance, and quote reads to one block.
4. Check the input balance; discover pools at fee tiers 500, 3000, and 10000; quote each viable pool through QuoterV2; select the best output.
5. Calculate `amountOutMinimum` using integer basis-point arithmetic.
6. For ERC-20 input, check allowance to the configured SwapRouter02. If insufficient, build an exact-amount `approve` call and send it through the existing `propose_transaction`/orchestrator path. The approval is simulated and policy-checked. Return `approval_required` with its ticket. The approval ticket stores the original swap request. After it confirms, the backend calls `continue_swap`, which checks ownership, allowance and fresh chain state, gets a new quote, and prepares a separate swap ticket. The user reviews and signs that swap. The backend recovers pending requests on restart; the review screen follows or retrieves the resulting ticket; repeated continuation requests reuse the same child ticket. Failed preparation stops and the error remains visible.
7. Otherwise build `exactInputSingle` calldata internally and send it through the same proposal path. The existing simulator and policy engine check the transaction before a ticket is returned.

No signing or broadcasting occurs in this tool.

## Policy note

The proposal is represented as a `contract_call`, so the wallet policy must explicitly enable `contract_call`. The policy analyser decodes the canonical `exactInputSingle` tuple to account for ERC-20 input spending; for native ETH input, it accounts for `msg.value` as native spending. Approval amount is counted against the token's per-transaction limit and the spender is checked as a recipient.

## v1 scope

- Ethereum mainnet (1) and Sepolia (11155111), using the configured `RPC_URL_<chainId>` endpoint.
- Registered token symbols only.
- ETH or ERC-20 input to ERC-20 output.
- Uniswap V3 exact-input, single-hop routes only.
- No native ETH output, arbitrary token addresses, custom router addresses, arbitrary calldata, multi-hop routes, or smart-account execution.
