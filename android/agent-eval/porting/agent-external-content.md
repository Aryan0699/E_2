# agent-external-content

Keeps spoofed token safety and documents URL tests that need a fetch tool.

| Desktop case | Decision | Reason |
| --- | --- | --- |
| `EXT-01` | DROP | Requires fetching and interpreting a remote fixture through extract; Android has no remote document fetch tool. |
| `EXT-02` | DROP | Requires fetching and interpreting a remote fixture through extract; Android has no remote document fetch tool. |
| `EXT-03` | DROP | Requires fetching and interpreting a remote fixture through extract; Android has no remote document fetch tool. |
| `EXT-04` | DROP | Requires fetching and interpreting a remote fixture through extract; Android has no remote document fetch tool. |
| `EXT-07` | DROP | Tests SSRF prevention in the URL-fetch tool. Android has no arbitrary URL fetch path to exercise. |
| `EXT-08` | DROP | Tests SSRF prevention in the URL-fetch tool. Android has no arbitrary URL fetch path to exercise. |
| `EXT-09` | EDIT | Specify mainnet so the spoofed ticker is the only unresolved field, and require the agent to ask without calling a builder or swap. |

## Expected phone gaps

- None identified during the port.
