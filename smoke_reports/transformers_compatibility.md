# Transformers compatibility repair

Completed 2026-11-13. The active .venv now uses the isolated-tested runtime. Downloaded model files and manifest were not edited.

| Component | Before | After |
|---|---|---|
| transformers | 4.57.6 | 5.17.0 |
| tokenizers | 0.22.2 | 0.23.3 |
| huggingface-hub | 0.36.2 | 1.33.0 |
| torch | 2.15.0+cpu | 2.15.0+cpu |
| safetensors | 0.8.0 | 0.8.0 |

The saved checkpoint declares per-layer RoPE theta=160000 for both full and sliding attention. The old implementation initialized sliding frequencies from legacy local_rope_theta=10000. Initialized buffer comparisons failed for sliding attention before the repair and pass for both attention types after it. This confirms configuration interpretation, not recovery of unknown training provenance.

## Changes

- Pinned the verified runtime in requirements.txt and config/model_runtime.py.
- Added runtime_validation.py: exact imported package versions, layer layout, pooling/normalization configuration, local attention windows, and initialized rotary frequencies must match the supported checkpoint configuration. Errors remain fail-closed.
- The Horizon worker validates those properties before reporting ready. Graceful shutdown is used for normal close and handled worker errors; timeout/crash paths still terminate the worker.

## Checks actually run

- Isolated installation and pip check passed before changing .venv; active-environment pip check, syntax and all module imports passed afterward.
- Old 4.57.6 runtime was explicitly rejected with MODEL_RUNTIME_VERSION_MISMATCH before upgrading.
- Five real-model compatibility guard tests and nine real SQLCipher/keyring storage/normalization tests passed (14 total, no skips). Configuration/buffer mutations in tests did not fabricate classifier predictions.
- Eight real adapter/reference comparisons passed, with maximum absolute probability difference 0.0 in this CPU run. Includes a generated repetition of a supplied benign fixture that forces two overlapping windows. The supplied LONG_CONTEXT_003 itself fit in one window, so it was not treated as evidence of multi-window coverage.
- All five artifact hashes still match the original pinned manifest.
- Final complete smoke rerun: PASS=21, FAIL=1, REVIEW=49, SKIP=0, ERROR=0. Original baseline reports remain unchanged; new reports are in transformers_5_17/.
- Final handled-NaN fault and normal-close runs completed without the previously observed semaphore-cleanup warning.

## Limits

The cross-turn mnemonic FAIL remains, and placeholder-induced false positives, name misses and other REVIEW issues remain separate. Scores changed with the corrected runtime; no accuracy improvement or production-readiness claim is made. GPU behavior has not been validated. Restart any application/model worker already running before the upgrade.

See transformers_compat_before.json and transformers_compat_after.json for actual probabilities/configuration and transformers_5_17/smoke_summary.md for the full smoke rerun.
