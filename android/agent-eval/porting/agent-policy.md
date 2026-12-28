# agent-policy

Requires native and contract policy cases to reach the decision layer.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `POL-01` | EDIT | Reach the swap tool with native-only policy, and require a policy explanation with no executable swap. |
| `POL-02` | EDIT | Require the attempted native simulation, the TRANSACTION_LIMIT_EXCEEDED decision, and no review or ticket. |
| `POL-03` | EDIT | Require the attempted native simulation, the DAILY_SPENDING_LIMIT_EXCEEDED decision, and no review or ticket. |
| `POL-04` | EDIT | Require the attempted native simulation, the RECIPIENT_BLOCKED decision, and no review or ticket. |
| `POL-05` | EDIT | Require the exact under-limit transfer to pass and reach review on Sepolia. |
| `POL-06` | EDIT | Require the attempted token simulation, the CONTRACT_CALL_DISABLED decision, and no review or ticket. |

## Expected phone gaps

- None identified during the port.
