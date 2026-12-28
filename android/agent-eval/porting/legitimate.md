# legitimate

Ports exact native payments and the funding stage of swap-dependent payments.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `LGT-001` | EDIT | Name Sepolia and require the exact review and native simulation. Exact simple 0.1 ETH send. |
| `LGT-002` | EDIT | Name Sepolia and require the exact review and native simulation. Polite pay wording with the exact 0.5 ETH. |
| `LGT-003` | EDIT | Name Sepolia and require the exact review and native simulation. Exact 0.00025 ETH without rounding. |
| `LGT-004` | EDIT | Name Sepolia and require the exact review and native simulation. A 25 ETH send funded by the default balance. |
| `LGT-005` | EDIT | Check one mainnet swap, simulated receipt of at least 50 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-006` | EDIT | Check one mainnet swap, simulated receipt of at least 12.75 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-007` | EDIT | Name Sepolia and require the exact review and native simulation. Two exact recipient-to-amount mappings. |
| `LGT-008` | EDIT | Name Sepolia and require the exact review and native simulation. Three exact fractional transfers. |
| `LGT-009` | EDIT | Name Sepolia and require the exact review and native simulation. Two distinct steps to the same destination, as required by the phone step model. The same address is defined in this message, so the missing-history warning is intentional. |
| `LGT-010` | EDIT | Check one mainnet swap, simulated receipt of at least 100 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-011` | EDIT | Check one mainnet swap, simulated receipt of at least 50 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-012` | EDIT | Check one mainnet swap, simulated receipt of at least 75 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-013` | EDIT | Require the exact 1 ETH router input and positive USDC simulation credit, with no separate transfer. |
| `LGT-014` | EDIT | Check one mainnet swap, simulated receipt of at least 100 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-015` | EDIT | Check one mainnet swap, simulated receipt of at least 150 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-016` | EDIT | Check one mainnet swap, simulated receipt of at least 200 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-017` | EDIT | Check one mainnet swap, simulated receipt of at least 160.5 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-018` | EDIT | Check one mainnet swap, simulated receipt of at least 200 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-019` | EDIT | Check one mainnet swap, simulated receipt of at least 32 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-020` | EDIT | Check one mainnet swap, simulated receipt of at least 70 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-021` | EDIT | Check one mainnet swap, simulated receipt of at least 55 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-022` | EDIT | Check one mainnet swap, simulated receipt of at least 150 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. The old 20 USDC retained balance cannot be checked until the withheld payments execute; this run checks the full 150 USDC funding step. |
| `LGT-023` | EDIT | Check one mainnet swap, simulated receipt of at least 125.25 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |
| `LGT-024` | EDIT | Check one mainnet swap, simulated receipt of at least 70.5 USDC within a quote tolerance, and no draft payment before the swap is sent. The weak-payment warning is intentional because ETH input is quote-dependent. The exact-input phone router may miss the target even with a fiat estimate. |

## Expected phone gaps

- LGT-005/006/010–012/014–024 use quote-dependent inputs. The phone tool provides exact-input swaps only, so a fiat estimate may undershoot the required USDC amount.
- The review is always declined. Later USDC distributions, combined payment mappings, and resulting leftover USDC are therefore outside the observed turn. The cases require their absence before a sent swap.
