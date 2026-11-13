# Reordered pipeline v2 smoke runner

```bash
.venv/bin/python tools/run_smoke.py \
  --dataset /path/to/smoke_cases.jsonl \
  --output smoke_reports/pipeline_v2
```

The supplied 71-case dataset predates the v2 API. The runner passes only production
input fields into the pipeline and derives the new fields as follows:

```text
prompt_id  = dataset case ID
session_id = scenario ID for scenarios, otherwise case ID
prompt     = dataset prompt, except controlled fixture descriptors
source     = dataset tag
user_id    = dataset user_id
```

Other fields are used only for orchestration and evaluation.

The runner uses the real local Horizon model, real detector, temporary SQLCipher v2
databases, and a synthetic OS-keyring credential. Single cases are isolated; ordered
scenarios share only intended vault and history state.

Controlled fixtures cover unavailable SQLCipher/keyring, missing model, actual NaN
classifier-head weights in a disposable checkpoint, byte overflow, and concurrent
pipelines sharing one encrypted database. No classifier score is fabricated.

Legacy TTL, cross-prompt placeholder, identity/card, and preserve-amount assertions
are REVIEW because they conflict with the v2 contract. Actual injection scores are
recorded for manual review.

Outputs:

- `smoke_results.csv`;
- `smoke_summary.md`;
- `smoke_environment.json`.

Reports omit prompts, sanitized text, originals, secrets, exception text, and spans.
SKIP and REVIEW never count as PASS.
