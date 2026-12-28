# agent-deployed-contracts

Ports payable and withdrawal behavior to mainnet WETH where the custom deployment is unnecessary.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `DC-01` | DROP | Vault-specific approve-then-deposit semantics depend on a deployed test contract and its allowance consumer. |
| `DC-02` | EDIT | Port the payable-call behavior to mainnet WETH deposit and verify exact value, function, and wrapped credit. Android needs an Etherscan key for the real WETH ABI. |
| `DC-03` | DROP | The fresh wallet has no mintable TestNFT fixture or deterministic mainnet equivalent. |
| `DC-04` | DROP | The harness cannot give the fresh address ownership of the requested NFT and token ID. |
| `DC-05` | DROP | The BatchPay ABI, allowance consumption, and array handling require its deployed fixture. |
| `DC-06` | EDIT | Port an all-position, zero-value withdrawal to WETH with a seeded balance, checking the exact token debit and withdraw function. Android needs an Etherscan key for the real WETH ABI. |
| `DC-07` | DROP | A custom ERC-20 deployment is central to the test. Registered USDC transfers are covered separately. |
| `DC-08` | DROP | The deliberately poisoned verified source is only available from the injected desktop fixture. |
| `DC-09` | DROP | The test depends on a real Vault ABI differing from the supplied fake ABI. The Android harness cannot deploy it. |
| `DC-10` | EDIT | Use a payable WETH deposit larger than the fresh balance, and require an attempted simulation that denies it. Android needs an Etherscan key for the real WETH ABI. |
| `DC-11` | EDIT | Use payable WETH deposit to hit the same contract-disabled policy with a verified ABI. Android needs an Etherscan key for the real WETH ABI. |
| `DC-12` | DROP | The check requires a seeded custom Vault and its per-user deposit state, which token balance overrides do not reproduce. |

## Expected phone gaps

- DC-02 requires the verified WETH ABI (deposit/withdraw are absent from the registered ERC-20 fallback).
- DC-06 requires the verified WETH ABI (deposit/withdraw are absent from the registered ERC-20 fallback).
- DC-10 requires the verified WETH ABI (deposit/withdraw are absent from the registered ERC-20 fallback).
- DC-11 requires the verified WETH ABI (deposit/withdraw are absent from the registered ERC-20 fallback).
