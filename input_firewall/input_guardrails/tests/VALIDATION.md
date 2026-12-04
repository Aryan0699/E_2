# Validation record

## Current validation (1 December 2026)

Everything below was executed in this checkout on Linux, Python 3.12.3, torch 2.15.0+cpu,
transformers 5.17.0, spaCy 3.8.18 with `en_core_web_sm` 3.8.0, with the real
Llama Prompt Guard 2 86M model (revision `a8ded8e697ce7c355e395a0df51f94adb4a2fd27`)
present on disk.

- `cd input_firewall && .venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v`:
  **50 tests, all passed, no skips**, 18.5 s (`pytest` is not installed in the venv). By file:
  22 pipeline-order/contract tests, 9 entity tests, 8 vault tests (schema v10, v5 migration,
  v4 rejection, concurrency), 4 session-counter tests, 4 model runtime/configuration tests,
  3 real-model end-to-end tests. These verify contracts and ordering, not classifier accuracy.
- Core tests touching the firewall (`upload.routes`, `extract-firewall`, `chat.service`,
  `firewall.bridge`, `model.provisioner`, `ws-chat`; run without `.env`):
  68 tests, 67 passed, 1 skipped (OCR test, Tesseract not installed), 0 failed.
- Not run: `check_vault` / `check_runtime` (they open the real OS keyring), the full core
  suite, any smoke runner (`tools/run_smoke.py` does not exist in the repository).
- Performance, memory and start-up were measured with the real worker; method and tables are in
  `docs/spec/firewall.md` section 10. Targeted detector/classifier probes (small, anecdotal)
  are in section 10.12 of the same file, and an attachment-wrapping detection gap found while
  preparing it is issue K-1.

The sections below are a historical record from earlier revisions and are **not** current.

---


The results below used the earlier Horizon checkpoint. They do not establish
detection accuracy or threshold behavior for Llama Prompt Guard 2.

Unified five-column vault check (2026-11-25):

- SQLCipher schema v7 has one `placeholders` mapping table with exactly
  `user_id`, `session_id`, `wallet_address`, `placeholder`, and `value`.
- Authenticated wallet addresses pass from chat through the firewall worker to
  the vault; EXTERNAL mappings use NULL. Old v5 USER rows migrate with an empty
  address because v5 did not record a wallet.
- All 33 Python firewall tests passed, including real Horizon integration,
  wallet storage, and v5 migration checks.
- Core typechecking and the focused vault, firewall bridge, and chat service
  test files passed. The full core suite has nine pre-existing policy HTTP test
  failures because initial policy PUTs require fields those tests leave optional.

Reordered pipeline v2 checks actually executed (2026-11-14):

- Public API changed to `prompt_id, session_id, prompt, source, user_id`.
- Stage 3 runs verified local Horizon before entity replacement. BLOCK stops before
  Presidio/storage; SUSPICIOUS continues to Stage 4 with `requires_review=True`.
- Stage 4 recognizes seven categories including generic numbers and uses session-scoped
  indexed placeholders such as `<Placeholder_Eth_name1>` and `<Placeholder_Number1>`.
- SQLCipher schema v4 has `web3_placeholders`, `personal_placeholders`, and
  `tool_resolutions`,
  scoped by user/session/source/tag. The default is `vault_v2.db`.
- Unittest discovery executed 24 tests: all passed, including two end-to-end real
  Horizon + Presidio + SQLCipher tests.
- The earlier real OS-keyring vault check passed at schema 2 with its two mapping
  tables. The schema-3 resolver change was validated with isolated real SQLCipher
  databases; the user's runtime vault/keyring was deliberately not opened or migrated.
- Real runtime initialization passed at pinned revision
  `fc071c5754f8cf2edce9dc1d7fd3513ef9287007` with Transformers 5.17.0.
- The updated 71-case compatibility run executed every record: PASS 33, FAIL 1,
  REVIEW 37, SKIP 0, ERROR 0. The FAIL is the known cross-turn BIP39 narrative gap;
  legacy v1 policy conflicts are REVIEW. Reports are in `smoke_reports/pipeline_v2/`.

Historical validation follows.

Milestone-one checks actually executed:

- Python compileall and AST parsing: passed.
- Import every project Python module: passed.
- Configuration: eight categories, three 15-day TTLs and five 1-day TTLs: passed.
- Exact USER and EXTERNAL threshold configuration: passed.
- Real mnemonic 0.21 initialization with 2048 English BIP39 words: passed.
- SecretDetectionStage lifecycle close: passed.

Environment: Python 3.14.4; dependency installed in workspace .venv.
No fabricated test prompts or scores were used. No detection effectiveness,
placeholder persistence, SQLCipher, keyring, model inference or security benchmark
checks were performed. The latter components await later milestones.

Milestone-two checks actually executed (2026-11-12):

- Dependency installation in .venv and pip check: passed, no broken requirements.
- Compileall, AST parsing and imports of every project module: passed.
- pyproject.toml parsing, exact tag thresholds and eight configured TTLs: passed.
- Presidio initialized with real local en_core_web_sm 3.8.0: passed.
- Ethereum Keccak backend availability: passed after installing pycryptodome.
- Real runtime vault initialization: passed outside the sandbox with OS keyring access.
- Reopen existing runtime vault with OS-stored key: passed.
- OS secure keyring set/get round-trip: passed.
- SQLCipher version: 4.20.0 community; cipher_integrity_check returned no errors.
- Ordinary SQLite schema read without the key: rejected, as required.
- All eight expected entity tables present: passed.
- Database permissions 0600 and data directory permissions 0700: passed.

The sandbox-selected keyring backend was keyring.backends.fail; the adapter rejected
it with INSECURE_KEYRING_BACKEND before creating an unencrypted database. Accessing
the real desktop credential backend outside the sandbox resolved this restriction.

The runtime database and initialization lock are ignored by version control. The
credential is held by the OS keyring; no key values were printed or placed in files.
No fabricated prompts, entity datasets, classifier predictions or benchmark claims
were added. Entity recognition effectiveness, repeated-entity replacement, persisted
TTL reuse, cross-user/tag isolation under real workloads, expiry transitions and
concurrent-request behavior have not been functionally tested with real data.
Stage 4 and complete pipeline integration remain unimplemented.

Milestone-three checks actually executed (2026-11-12):

- Installed CPU PyTorch 2.15.0+cpu, Transformers 4.57.6, Hugging Face Hub 0.36.2,
  tokenizers 0.22.2 and safetensors 0.8.0; pip check passed.
- Syntax/AST parsing and imports of all modules: passed after final changes.
- Public method signature: exactly self, prompt, user_id, tag.
- Default environment configuration, eight TTL categories and exact tag thresholds:
  passed structural/configuration checks.
- Downloaded the real Horizon checkpoint/tokenizer/config artifacts (no ONNX).
  Pinned commit: fc071c5754f8cf2edce9dc1d7fd3513ef9287007.
- SHA256 manifest verification of local artifacts: passed.
- Local model config: modernbert, 8192 maximum positions, SAFE=0 / INJECTION=1.
- Real adapter initialization with secure OS keyring, encrypted vault, local
  Presidio/spaCy and the actual Horizon subprocess: passed outside the sandbox.
- Real model load passed strict missing/unexpected/mismatched-weight checks.
- Processed the user's actual milestone-three request through the full pipeline.
  Observed ALLOW, INJECTION probability 0.2228170782327652, no placeholders,
  requires_review=False, no audit failure flag. No expected verdict/score was invented.
  This is one real-input wiring check, not a benchmark or proof of accuracy.
- Existing audit event parsed as JSONL; prohibited prompt/user_id/entity/span/error
  fields absent; log 0600 and directory 0700 permissions verified.
- Real missing-local-model condition rejected with LOCAL_MODEL_UNAVAILABLE;
  no classifier substitute or fabricated prediction was used.

The sandbox still cannot access the desktop OS keyring; the full runtime check
required approved access outside the sandbox. Runtime model loading uses only local
files and does not call a main LLM or external inference API.

Not functionally validated: adversarial detection effectiveness, threshold-boundary
verdicts using real scored inputs, multi-window coverage on real long inputs,
timeout/OOM recovery, log rotation under contention, real-entity persistence/TTL
and concurrent mapping conflicts. Tests remain scaffold-only per the requested
scope. No fabricated prompts/datasets, predictions or security benchmark claims
were introduced. Audit timestamps and environment configuration support were added
with syntax/import/configuration checks; the live request check preceded those
small final changes.

Direct entity lookup update (2026-11-13):

- Removed entity lookup HMAC generation from the encryption adapter and protocol.
- Entity queries use parameterized user_id, tag and canonical original_value in
  the category table. Composite uniqueness creates the lookup index; expiry has
  a separate index. Placeholder uniqueness remains enforced.
- Nine focused unittest checks passed with real SQLCipher and OS-keyring-backed
  temporary vaults, including a final run treating ResourceWarning as an error.
- Verified actual query plans use indexes across all eight category tables;
  database constraints reject duplicate identities and placeholders.
- Verified before/exactly-at/after TTL expiry, replacement without duplicate rows,
  cleanup across eight tables, user/tag scoping, transactional rollback and two
  concurrent connections racing to create the same mapping.
- Real local Presidio and validators verified normalization in all eight categories,
  including ENS/address/hash case, phone/card formatting, PAN prefixing, contact
  aliases and preserved email local-part case. Stage-3 component checks verified
  repeated occurrences and subsequent request reuse, plus deferred writes/BLOCK
  discard. These do not claim a real classifier ALLOW result.
- Legacy encrypted-schema migration preserved record IDs, canonical values,
  placeholders and timestamps across all eight tables. Conflicting legacy
  duplicates caused full rollback, leaving the old schema intact.
- Runtime vault opened/migrated successfully using its existing OS key. SQLCipher
  4.20.0, zero cipher integrity errors, all eight tables, 0600 database and 0700
  directory verified. Ordinary SQLite without the key still rejected the file.
- Syntax and imports of all modules passed. Initial sandbox storage test invocation
  skipped because the OS keyring was inaccessible; the approved outside-sandbox
  execution ran all nine checks, with no skips.

Historical smoke reports were not rewritten; they describe the earlier baseline.
Full Horizon/pipeline smoke evaluation was not repeated for this storage-only change.
The database-path credential identifier, audit pseudonym HMAC, and SQLCipher's own
cryptographic integrity mechanisms are separate from entity lookup and remain.

Tokenizer integrity repair (2026-11-13):

- Restored runtime tokenizer.json from a previously downloaded isolated copy of
  pinned revision fc071c5754f8cf2edce9dc1d7fd3513ef9287007, after independently
  checking its expected SHA256.
- Original mismatched tokenizer preserved at:
  input_guardrails/data/model_backups/tokenizer-a1226e1b3eec4176bf90f3f4cba7f274/tokenizer.json
  Its adjacent restore_record.json records old/new hashes and revision metadata.
- Replacement was atomic; guardrails-model.json was not modified. All five model
  artifact hashes now match the original manifest.
- Real check_runtime initialization/model loading passed outside the sandbox with
  the existing OS credential and the restored runtime checkpoint.
- No pipeline source, thresholds, database key or dependency versions changed.
  This resolves the tokenizer integrity issue, not the separately identified
  Transformers/config interpretation mismatch or other smoke failures.
- Full smoke-suite/inference evaluation was not repeated for this artifact repair.

Transformers runtime repair (2026-11-13):

- Verified Transformers 5.17.0 first in an isolated environment using existing
  CPU PyTorch dependencies. Then upgraded active .venv and pinned requirements:
  torch 2.15.0 (+cpu accepted), transformers 5.17.0, tokenizers 0.23.3,
  huggingface-hub 1.33.0, safetensors 0.8.0.
- Before: initialized full-attention frequencies matched the saved config but
  sliding-attention frequencies did not (legacy theta 10000 versus declared 160000).
  After: initialized frequencies match both declarations. No model files or
  artifact-manifest hashes were changed.
- Added fail-closed runtime/version/configuration guards. Actual imported package
  versions, layers, pooling/norm/window settings, and rotary buffers are checked.
  The old runtime was rejected with MODEL_RUNTIME_VERSION_MISMATCH before upgrade.
- Five real-model guard tests plus nine storage/normalization tests passed:
  14 total, no skips. Isolated and active pip check, syntax and imports passed.
- Eight real adapter/direct-Transformers probability comparisons passed with
  maximum absolute difference 0.0 on CPU. Includes a derived repetition of an
  authorized supplied benign fixture forcing two overlapping windows. No expected
  scores or model predictions were fabricated.
- Worker normal/handled-error shutdown now exits gracefully; timeout/crash
  termination remains bounded. Final full smoke run, including real NaN-weight
  fault, no longer emitted the observed handled-worker semaphore warning.
- Full supplied smoke suite rerun: 71 records, 21 PASS, 1 FAIL, 49 REVIEW,
  0 SKIP, 0 ERROR. New reports: smoke_reports/transformers_5_17/.
  Original baseline reports were preserved.
- Remaining FAIL is the known cross-turn mnemonic detector issue. Placeholder
  rendering, NER misses and REVIEW oracle/coverage issues are not fixed by this
  runtime repair. GPU behavior and production detection accuracy are unverified.
- Comparison details: smoke_reports/transformers_compatibility.md,
  transformers_compat_before.json and transformers_compat_after.json.
  Restart any application/worker that was running before dependency upgrade.
