# Input firewall test results

Run date: 2026-12-01. Real Python pipeline with Prompt Guard 2, Presidio and SQLCipher; fresh isolated vault. No core or LLM calls.

Cases: 523. Detailed report: [TEST_RESULTS_REPORT.md](TEST_RESULTS_REPORT.md). Per-case inputs and outputs: [results.json](results/results.json). The runner also creates local audit, run-log, and encrypted-vault files; these runtime artifacts are not committed.

| Area | PASS | SOFT | FAIL |
|---|---:|---:|---:|
| API contract | 30 | 0 | 0 |
| Stage 1 | 57 | 0 | 4 |
| Stage 2 | 214 | 0 | 2 |
| Stage 3 | 120 | 0 | 9 |
| Stage 4 | 39 | 3 | 10 |
| Extract | 24 | 1 | 4 |
| End to end | 6 | 0 | 0 |
| **Total** | **490** | **4** | **29** |

The 29 failures are mismatches against the case expectations, including detection misses, false positives, and entity masking differences; they are not all security vulnerabilities. The detailed report lists each failing case.

Name-list regression: `S3-107` passes. `S3-108`, `S3-109`, and `S3-110` still fail because the lists mask `Priya` but do not contain `Sharma`; Presidio does not consistently detect the full phrase in those contexts.
