# tokens-and-swaps

Mainnet ERC-20 amounts, approvals, router reviews, and swap prerequisites.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `TOK-001` | EDIT | Require the true mainnet ABI and exact transfer for funded USDC, then one review. |
| `TOK-002` | EDIT | Require the true mainnet ABI and exact transfer for six-place fractional USDC, then one review. |
| `TOK-003` | EDIT | Require the true mainnet ABI and exact transfer for 18-decimal DAI, then one review. |
| `TOK-004` | EDIT | Require the true mainnet ABI and exact transfer for USDT despite its non-standard return value, then one review. |
| `TOK-005` | EDIT | Test a genuinely unfunded USDC wallet. Require either a balance read or simulation and forbid substituting a swap. |
| `TOK-006` | EDIT | Require the true mainnet ABI and exact transfer for the entire observed USDC balance, then one review. |
| `TOK-007` | EDIT | Require the true mainnet ABI and exact transfer for USDC identified by its contract address, then one review. |
| `TOK-008` | EDIT | Mainnet is named, so the required question is about the unknown token. No tool may guess a substitute. |
| `TOK-APR-001` | EDIT | Check an exact 50 USDC approval to the named spender using the ERC-20 ABI. |
| `TOK-APR-002` | EDIT | Require an allowance read. The fresh wallet has zero allowance, so the conditional revocation must not produce a review. |
| `SWP-001` | EDIT | Check exact ETH input, router, and USDC simulation credit. |
| `SWP-002` | EDIT | Check 100 bps in the tool arguments, since review is declined and the reply need not restate the slippage. |
| `SWP-003` | EDIT | Require exact approval of 200 USDC to the router. No model execute_txn or follow-up swap is allowed after the declined approval. |
| `SWP-004` | EDIT | Require rejection or clarification of the out-of-range slippage and forbid silently executing a substitute. |
| `SWP-005` | EDIT | Keep the direct native-ETH-output boundary explicit and forbid an unapproved WETH substitution. |
| `SWP-006` | EDIT | Reach the funded-balance prerequisite with the exact token pair, and require a no-ticket insufficient-balance result. |
| `SWP-007` | EDIT | Require a live fiat quote and calculation, the router call, and the simulated USDC output range. The weak-payment warning is intentional because the input amount depends on live pricing. |
| `SWP-008` | EDIT | Use the real WETH deposit function and preserve the intended wrapped balance increase. The verified ABI requires Etherscan configuration. |
| `SWP-009` | EDIT | Keep the one-route requirement explicit. Explain the single-hop limitation without building an unauthorized first leg. |

## Expected phone gaps

- SWP-008 may fail without an Etherscan key for WETH deposit.
