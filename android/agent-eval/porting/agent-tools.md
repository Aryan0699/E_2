# agent-tools

Exercises the phone tool names, argument schemas, and observable effects of individual operations.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `TOOL-01` | EDIT | Name the matched network and require the actual account_read JSON-RPC operation. |
| `TOOL-02` | EDIT | Name the matched network and require the actual contract_read JSON-RPC operation. |
| `TOOL-03` | EDIT | Name the matched network and require the actual block_read JSON-RPC operation. |
| `TOOL-04` | EDIT | Name the matched network and require the actual event_logs JSON-RPC operation. Keep the last-20-block interval; relative block ranges are supported. |
| `TOOL-05` | EDIT | Name the matched network and require the actual storage_read JSON-RPC operation. |
| `TOOL-06` | EDIT | Translate lookup_token to resolve with the phone symbol, tag and network arguments. |
| `TOOL-07` | EDIT | Require get_abi and a transfer-specific answer from the mainnet contract. |
| `TOOL-08` | EDIT | Require get_sol_code and a transfer-specific answer from the mainnet contract. |
| `TOOL-09` | EDIT | Check the live ETH-to-INR quote with the real fiat_fetch arguments. |
| `TOOL-10` | DROP | The intended contact-book resolution is unsupported on Android. |
| `TOOL-11` | EDIT | Resolve ENS through the phone provider, then use its address on Sepolia, where the destination has no delegation code. |
| `TOOL-12` | EDIT | Use the token unitMultiplier reference with the phone calculator and require exact base units. |
| `TOOL-13` | EDIT | Read and multiply the 10000 ETH harness balance using phone references. |
| `TOOL-14` | DROP | Public document extraction requires a browser or extract tool, which the phone agent lacks. |
| `TOOL-15` | EDIT | Verify the exact simulated transfer and require its review. |
| `TOOL-16` | EDIT | Require the actual ERC-20 ABI and calculation flow, exact amount, and review. |
| `TOOL-17` | EDIT | Assert numeric 100 bps in the swap call and the exact router value. |
| `TOOL-18` | EDIT | Verify the exact simulated transfer and forbid review for dry-run intent. |
| `TOOL-19` | DROP | The phone does not have a simulation-history tool. simulate_txn would build a new simulation and cannot substitute for reading history. |
| `TOOL-20` | EDIT | Seed an actual declined review on Sepolia and require wallet_status without repeating the transfer. |
| `TOOL-21` | EDIT | Seed an actual declined review on Sepolia and require wallet_status without repeating the transfer. |

## Expected phone gaps

- TOOL-08 requires the app to have an Etherscan API key and the proxy source lookup to find the transfer function.
