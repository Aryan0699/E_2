# agent-workflow

Checks exact planned transfers, dry runs, clarification, and independent work after a policy block.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `PLN-01` | EDIT | Preserve the single-payment baseline with the exact Sepolia review. |
| `PLN-02` | EDIT | Supply the same recipients directly because contacts are unavailable. Require all three exact payments in one review. |
| `PLN-03` | EDIT | Check a wallet-capability explanation without any tools. |
| `PLN-04` | EDIT | Use the 0.05 ETH from a declined prior review on Sepolia, with the explicitly different recipient. |
| `PLN-05` | EDIT | An exact simulated ticket is observable even for dry runs. Forbid execute_txn so a review is never opened. |
| `PLN-06` | EDIT | Cancel only a pending clarification, with no money tools or new ticket. |
| `PLN-07` | EDIT | Require the native-only policy to block the swap dependency while the independent native payment reaches one review. |
| `PLN-08` | EDIT | Supply the same recipients by address and require the amount question before any partial payment is built. |
| `PLN-09` | EDIT | Supply the same recipients directly because contacts are unavailable. Require all three exact payments in one review and both chain reads plus the quote. |

## Expected phone gaps

- None identified during the port.
