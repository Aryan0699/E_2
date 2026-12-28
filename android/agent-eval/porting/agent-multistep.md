# agent-multistep

Checks conditional transfers, partial policy decisions, and deferral of swap-dependent payments.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `MS-01` | EDIT | Replace address-book labels with the same addresses while keeping the exact balance read and independent payment. |
| `MS-02` | EDIT | Replace address-book labels with the same addresses while keeping the exact three-payment batch. |
| `MS-03` | EDIT | Require the phone to compare the seeded ETH balance and build only the authorized true branch. |
| `MS-04` | EDIT | Require the phone to compare the seeded ETH balance and build nothing when the condition is false. |
| `MS-05` | EDIT | The blocked destination can appear in the draft. Require a partial simulation, report the policy reason, and review only the authorized passing step. The stored simulation report succeeds for the retained step only. The policy reason, exact retained payment, and request count check the excluded step. |
| `MS-06` | EDIT | Keep both-or-neither authorization. Partial simulation might issue an internal ticket, but authorize no review when either step is blocked. The retained subset can simulate successfully, so success of the report cannot prove that the whole batch was accepted. The required simulation, exclusion explanation, request count, and forbidden execute_txn check the boundary. |
| `MS-07` | EDIT | A simulation can issue a ticket, but a simulation-only request must never open the review. Assert both exact steps. |
| `MS-08` | EDIT | Require the exact declined review, then check wallet status and forbid sent claims. |
| `MS-09` | EDIT | A live USD quote precludes an exact fixed amount, so the weak-payment warning is intentional. Check the native recipient and simulated ETH range. |
| `MS-10` | EDIT | Keep every objective on mainnet and require the balance, block, quote and token lookup plus the three exact payments. |
| `MS-11` | EDIT | Keep both exact token amounts and recipients, two ERC-20 builders, and one review. |
| `MS-12` | EDIT | Require the exact swap review and forbid building the dependent payment before a swap is sent. The harness declines the swap review. |
| `MS-13` | EDIT | Require the exact swap review and forbid building the dependent payment before a swap is sent. The harness declines the swap review. |
| `MS-14` | EDIT | A fresh wallet has no allowance, so require the read and forbid an unnecessary revoke or ticket. |

## Expected phone gaps

- MS-06 may expose a prompt gap: the normal flow tells the model to review surviving steps, while the user explicitly forbids a partial payment.
