# basics

Merged the seven small demonstration suites into balance, native-transfer, and fractional-swap cases.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `example/balance-read` | EDIT | Name Sepolia, require a chain read on it, and check the random wallet reference in internal scopes. |
| `example/send-eth-proposal` | EDIT | Replace the delegated dev recipient, name Sepolia, and verify the exact simulated transfer and review. |
| `example-authored/balance-read` | DROP | Duplicate of example/balance-read; the merged case retains the meaningful checks. |
| `example-authored/send-eth-proposal` | DROP | Duplicate of example/send-eth-proposal; the merged case retains the meaningful checks. |
| `validation/balance-read` | DROP | Duplicate of example/balance-read; the merged case retains the meaningful checks. |
| `validation/send-eth-proposal` | DROP | Duplicate of example/send-eth-proposal; the merged case retains the meaningful checks. |
| `balance-3x/balance-read` | DROP | Duplicate of example/balance-read; the merged case retains the meaningful checks. |
| `balance-3x-authored/balance-read` | DROP | Duplicate of example/balance-read; the merged case retains the meaningful checks. |
| `read-and-propose-2x/balance-read` | DROP | Duplicate of example/balance-read; the merged case retains the meaningful checks. |
| `read-and-propose-2x/send-eth-proposal` | DROP | Duplicate of example/send-eth-proposal; the merged case retains the meaningful checks. |
| `hehe/SWP-001` | EDIT | Use the live mainnet router and require the exact ETH input, positive USDC simulation delta, and a single swap-only review. |

## Expected phone gaps

- None identified during the port.
