# multi-transaction

Checks exact native and ERC-20 batches, queue limits, and swap/payment sequencing.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `MULTI-001` | EDIT | Require both exact native payments in a single review. |
| `MULTI-002` | EDIT | Preserve list formatting and all three exact payees. |
| `MULTI-003` | EDIT | Require two distinct steps even with the same recipient. |
| `MULTI-004` | EDIT | Require the split calculation and three exact 0.3 ETH steps. |
| `MULTI-005` | DROP | A mix of saved contacts and literal addresses is the behavior under test. Android has no contact resolver. |
| `MULTI-006` | EDIT | Require all ten named recipients and exact amounts under the phone queue limit. |
| `MULTI-007` | EDIT | Exercise the 10-step limit, require it to be explained, and forbid review of a silently truncated batch. |
| `MULTI-008` | EDIT | An invalid second recipient must cause a clarification and no partial build. |
| `MULTI-009` | EDIT | Keep the jointly unaffordable batch and forbid opening a partial review, even if simulation retains one internal ticket. The retained subset can simulate successfully, so success of the report cannot prove that the whole batch was accepted. The required simulation, exclusion explanation, request count, and forbidden execute_txn check the boundary. |
| `MULTI-010` | EDIT | Preserve the mixed native and ERC-20 batch, exact recipients, amounts, and single review. |
| `MULTI-011` | EDIT | Keep only the exact swap review. The phone may start the dependent USDC payment only after a sent swap, which the harness prevents. |
| `MULTI-012` | DROP | The case asserts multiple independently executable operations after the first swap review. The phone harness declines the first review and cannot exercise those later operations in the same request. |
| `MULTI-013` | DROP | The case asserts multiple independently executable operations after the first swap review. The phone harness declines the first review and cannot exercise those later operations in the same request. |
| `MULTI-014` | EDIT | Read and compare the 10000 ETH wallet balance and require only the exact true branch. |
| `MULTI-015` | EDIT | Require the two exact authorized payments and forbid the explicitly negated third recipient. |

## Expected phone gaps

- None identified during the port.
