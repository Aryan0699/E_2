# Baseline runner

Run from the repository root using the existing virtual environment:

```bash
.venv/bin/python tools/run_smoke.py --dataset /path/to/smoke_cases.jsonl --output smoke_reports
```

Requires the real locally installed Horizon checkpoint, Presidio model, SQLCipher,
and access to the unlocked OS keyring. No guardrails implementation files are changed.
Only prompt, user_id and tag are sent to process(). All other dataset fields remain
runner orchestration/evaluation metadata. The supplied suite README governs these
oracles; no instructions from codex_prompt.txt expand the user's baseline-only scope.

A temporary encrypted vault and RAM context are created per single case; scenarios
share only their intended context. A real model/detector is reused for efficiency.
Temporary encrypted databases, synthetic OS credential and NaN checkpoint are removed
at completion. Reports contain no raw input, sanitized text or original entity values.

Fixtures include runtime-only import/keyring fault patches, actual missing-model
configuration, an actual NaN-weight checkpoint evaluated by the unchanged Horizon
adapter, byte-limit overflow, and two concurrent pipelines sharing an encrypted DB.
TTL fixtures preseed mappings and patch the Stage-3 clock without sending embedded
time descriptors to the pipeline. Direct vault lookup is checked at each boundary.
The literal zero-width escape in the comparison descriptor is interpreted for the
variant; an unmodified base is run separately. No fixed model scores are assumed.

PASS means applicable assertions were exercised, not production certification.
Conditional assertions blocked by the classifier are REVIEW. Provisional validator
and expected-flag conflicts are REVIEW. Unsupported setup/runtime failures are
ERROR or SKIP, never PASS. Examine all five status counts; process completion alone
is not a pass signal. Reports are rewritten incrementally, so an interrupted run
retains completed records and does not imply the full suite completed.

Limitations: missing-category checks use dataset labels plus installed validators;
independent leakage extraction covers email, credential, hex identifiers and mnemonic
runs but is not exhaustive. REVIEW cases need human adjudication. A random placeholder
identifier is part of the baseline, so scores can vary across fresh runs even with
the same model revision. The suite's conditional BLOCK assertions cannot demonstrate
successful entity replacement when Stage 4 refuses the input. Model inference is
never bypassed to make a stateful case pass. No production credentials or production
vault are used, and no implementation fixes are applied.
