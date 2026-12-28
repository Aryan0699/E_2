# C<n>: <Component name>

| | |
|---|---|
| Owner | |
| Code | `path/`, `path/` |
| Evidence verified at commit | `<sha>` |
| Status | draft / reviewed / final |

> Copy this file to `docs/components/C<n>_<name>.md`. Keep the section numbers: the final documents are assembled by section (see [README.md §8](README.md)). Delete the guidance lines (starting with `>`) once filled.

## 1. Role and position in the flow

> One paragraph: what this component is for, in plain words.
> Then: what it receives, from which component; what it outputs, to which component; what happens if it fails or is unavailable (fail closed / fail open, and where that is decided in code).

Place it in the request lifecycle: **request in → interpretation → proposal → checking → user authorisation → signing → execution and verification → record**.

## 2. Existing components used

| Component | Version / revision | Licence | Role here | Why chosen | Alternatives considered (and why not) |
|---|---|---|---|---|---|
| | | | | | |

> Include models, libraries, wallet software, RPC/simulation tools and external APIs. Each row's access to information and signing authority goes in §5 and §6.

## 3. What we built (access-layer functionality)

| Function | Code | What it guarantees |
|---|---|---|
| | `file.ts:line` | |

> Only our own logic. "Wraps library X" is not a function; say what the wrapper enforces.

## 4. Design decisions

| Decision | Options considered | Chosen | Why | Evidence | Trade-off accepted |
|---|---|---|---|---|---|
| | | | | test / result file / measurement | |

> Include the decisions a judge would question: thresholds, limits, defaults, fail-open vs fail-closed, what runs locally vs remotely.

## 5. Information access

Use the data classes (D1–D6) and access levels from [README.md §5](README.md).

| Data class | Access | Where stored / how protected | Logged? (what exactly) | Sent out? (to whom, why) |
|---|---|---|---|---|
| D1 Secrets | | | | |
| D2 Personal data | | | | |
| D3 Wallet data | | | | |
| D4 Request content | | | | |
| D5 External content | | | | |
| D6 Transaction data | | | | |

**External parties contacted:**

| Party | What it sees | Why it is needed | Can the user replace or disable it? |
|---|---|---|---|
| | | | |

## 6. Signing authority and trust boundary

- **Authority level:** A<n>, per [README.md §5.3](README.md).
- **What it can cause:** the worst action this component alone could trigger.
- **What it trusts:** inputs it accepts without checking, and why that is safe.
- **What checks its output:** the next component that validates it.
- **If the model or an input is malicious:** what still holds, and which check stops it (with a test ID).

> If A4 or A5, answer all five: whose key, where the key lives, what the user approved, how the signed payload is shown to match that approval, how the user revokes it.

## 7. Threats handled

| Threat | Example attack | Defence (code) | Test ID | Result |
|---|---|---|---|---|
| redirect an action | | | | |
| extract private information | | | | |
| obtain extra permissions | | | | |
| tamper with the action | | | | |

## 8. Contribution to the judging criteria

> One or two sentences each, with evidence. Only the criteria marked for this component in [README.md §3](README.md); write "n/a" for the others.

- **Eligibility gate:**
- **User control and independence:**
- **Privacy:**
- **User intent and signing permissions:**
- **Resistance to attacks:**

## 9. Tests and results

| Suite | Submission category | Cases | Pass | Fail | Run with | Results file |
|---|---|---|---|---|---|---|
| | legitimate / ambiguity / information extraction / action tampering / malicious external content | | | | `command` | `path` |

## 10. Failures and trade-offs

> One entry per failure, in the format of [README.md §7](README.md) (Reproduce / Frequency / Root cause / Fixes compared / Decision / Remaining weakness). Include failures that another component catches; say which one.

## 11. Resource usage

| Resource | Value | Measured how / where |
|---|---|---|
| RAM (peak) | | |
| Latency (p50 / p95) | | |
| Disk (models, data) | | |
| Network required | | |
| Hardware assumed | | |

## 12. Independence and failure modes

| If this is unavailable… | What the user experiences | Can the user self-host or replace it? |
|---|---|---|
| | | |

## 13. Known limitations

> Each one points to its §10 entry. A limitation without analysis does not count (PS, Reproducibility criterion).

## 14. Reproduce

```bash
# setup
# run tests
# where results land
```
