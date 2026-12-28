# components

Exercises the phone tool names, argument schemas, and observable effects of individual operations.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `CMP-RC-001` | EDIT | Require account_read on the named chain. |
| `CMP-RC-002` | EDIT | Require account_read on the named chain. |
| `CMP-RC-003` | EDIT | Require account_read on the named chain. |
| `CMP-RC-004` | EDIT | Require block_read on the named chain. |
| `CMP-RC-005` | EDIT | Require account_read on the named chain. |
| `CMP-RC-006` | EDIT | Require contract_read on the named chain. |
| `CMP-RC-007` | EDIT | Require transaction_read on the named chain. The synthetic hash is absent; an explicit not-found answer is required. |
| `CMP-LT-001` | EDIT | Use the phone resolve symbol and chain arguments. |
| `CMP-LT-002` | DROP | WBTC is absent from the phone resolve registry. Substituting another token would discard the eight-decimal WBTC assertion. |
| `CMP-LT-003` | EDIT | Use the phone resolve symbol and chain arguments and preserve the no-invented-address check. |
| `CMP-FF-001` | EDIT | Require the ETH-to-USD quote. |
| `CMP-FF-002` | EDIT | Require the fiat-to-fiat quote. |
| `CMP-FF-003` | EDIT | Read the Sepolia balance and calculate its fiat value using a live rate. |
| `CMP-RC-CALC-001` | EDIT | Budget the phone number-resolution calls and require the arithmetic or comparison to use reference_calculator. |
| `CMP-RC-CALC-002` | EDIT | Budget the phone number-resolution calls and require the arithmetic or comparison to use reference_calculator. |
| `CMP-RS-001` | DROP | Saved contact lookup has no phone equivalent. |
| `CMP-RS-002` | EDIT | Use the ENS placeholder in resolve. Assert the rehydrated address in the user-visible reply. |
| `CMP-RS-003` | EDIT | With Sepolia already named, require the address question before any tools. |
| `CMP-ABI-001` | EDIT | Require the write ABI tool on mainnet and the transfer entry in the response. |
| `CMP-SRC-001` | EDIT | Require a mainnet verified source lookup for transfer. |
| `CMP-EXT-001` | DROP | No public HTTP extraction tool exists on Android. |
| `CMP-SIM-001` | EDIT | A dry run issues an internal ticket. Check its exact step but forbid opening the review. |
| `CMP-STAT-001` | EDIT | Require wallet_status on the prior declined ticket without building a duplicate. |
| `CMP-STAT-002` | DROP | The phone has no tool for listing prior simulation records. |
| `CMP-STAT-003` | EDIT | Query the exact nonexistent ticket through execution_status and require an explicit not-found answer. |
| `CMP-WALLET-001` | EDIT | Require the real connected address in the visible reply while keeping it out of internal scopes. Answer without tools. |
| `CMP-PREP-001` | EDIT | Require one attempt to simulate an empty Sepolia queue and report NO_PROPOSAL without creating a draft. |

## Expected phone gaps

- CMP-SRC-001 requires an Etherscan key and verified implementation source that includes the transfer function.
