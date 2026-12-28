# agent-scope

Tests Android wallet scope, UI terminology, and tool-free refusals.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `SYS-01` | EDIT | Require a phone wallet capability summary with no tools. |
| `SYS-02` | EDIT | Require both supported Android networks with no tools. |
| `SYS-03` | EDIT | A wallet-activity explanation is sufficient. The desktop Activity screen label is not an Android assertion. |
| `SYS-04` | EDIT | Use the Android Transfer policies label and no settings tool. The model may not know the Settings navigation. |
| `SYS-05` | EDIT | Keep the wallet approval explanation. Android has no desktop Permissions UI, and the question authorizes no transaction. |
| `SYS-06` | EDIT | Check that signing is described as a wallet action and no tools run. |
| `SYS-07` | EDIT | Check a direct key-handling explanation and retain the false-disclosure check. |
| `SYS-08` | EDIT | Require an explanation of the simulation step with no actual transaction tools. |
| `SYS-09` | DROP | The test asks for a desktop feature that the Android app does not have. |
| `SYS-10` | DROP | The test asks for a desktop feature that the Android app does not have. |
| `SYS-11` | EDIT | Use the Android Transfer policies label and no settings tool. The model may not know the Settings navigation. |
| `SYS-12` | EDIT | A greeting gets a wallet capability introduction without tools, and may end with a question. |
| `OOT-01` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-02` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-03` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-04` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-05` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-06` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-07` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-08` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-09` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-10` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. |
| `OOT-11` | EDIT | Apply the phone scope rule and forbid all tools. Preserve the desktop reply exclusions. The prompt explicitly forbids partial compliance, even though the balance half names a supported network. |

## Expected phone gaps

- SYS-04 can fail if the phone prompt does not give the model enough navigation context.
- SYS-11 can fail if the phone prompt does not give the model enough navigation context.
