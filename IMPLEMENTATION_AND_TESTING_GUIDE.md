# Input Guardrails: Implementation, Flow, and Test Reproduction Guide

## 1. Purpose and current scope

This project is a local Python input-security pipeline. It accepts a piece of text,
checks and sanitizes it through exactly four stages, and returns a structured result.
The four stages are:

1. canonicalization and bounded decoding;
2. secret detection;
3. sensitive-entity detection and placeholder replacement;
4. prompt-injection scoring with the local Horizon model.

The component does **not** send the accepted prompt to a main language model, sign a
transaction, call a wallet, authorize a tool, crawl a website, or execute the user's
instructions. Its final output is only a guardrail decision and, for non-blocked
requests, a sanitized prompt that a separate application may choose to use.

An `ALLOW` result means that this pipeline did not cross its configured blocking or
review threshold. It is not permission to perform a financial, wallet, or tool action.
An `EXTERNAL` input remains untrusted even if its verdict is `ALLOW`.

This document describes the implementation as it exists now. It also records the
tests that have actually been run and explains how another developer can reproduce
them without using the production vault or inventing model results.

## 2. End-to-end architecture

```text
Calling application
    |
    | process(prompt: str, user_id: str, tag: "USER" | "EXTERNAL")
    v
GuardrailPipeline
    |
    +-- Stage 1: canonicalize and discover encoded scan candidates
    |       output: clean_text, scan_text, decoded_segments, flags
    |
    +-- Stage 2: detect secrets in scan_text and decoded_segments
    |       output: stop/detected decision, safe reason code, flags
    |       USER only: maintain bounded five-turn RAM history
    |
    +-- Stage 3: detect entities and prepare replacements
    |       reads: encrypted SQLCipher vault for an unexpired mapping
    |       output: sanitized text, sanitized decoded views,
    |               pending mappings in RAM, flags
    |       no new mapping is written yet
    |
    +-- Stage 4: local Horizon prompt-injection classification
    |       input: only Stage-3-sanitized views
    |       output: injection probability and threshold verdict
    |
    +-- Commit or discard
    |       ALLOW/SUSPICIOUS -> atomically commit Stage-3 mappings
    |       BLOCK            -> discard pending mappings
    |
    +-- Build response and write metadata-only audit event
    v
GuardrailResponse
```

The public factory is `create_guardrail()` in `input_guardrails/main.py`. The public
processing API is `GuardrailPipeline.process()` in
`input_guardrails/core/pipeline.py`.

## 3. What the caller supplies

The caller supplies exactly three values:

| Field | Type | Meaning |
|---|---|---|
| `prompt` | `str` | The text to inspect. The default maximum is 65,536 UTF-8 bytes. |
| `user_id` | non-empty `str` | An application-provided authenticated user/session identity. It scopes history and entity mappings. |
| `tag` | `"USER"` or `"EXTERNAL"` | The origin of the text. The application assigns it; text must never assign its own trust tag. |

Example:

```python
from input_guardrails import create_guardrail


def run_request(prompt: str, authenticated_user_id: str) -> dict:
    with create_guardrail() as guardrail:
        # Optional warm-up. Without it, Stage 4 loads lazily on the first request.
        guardrail.classifier.load()
        response = guardrail.process(
            prompt=prompt,
            user_id=authenticated_user_id,
            tag="USER",
        )
        guardrail.clear_user_context(authenticated_user_id)
        return response.to_dict()


if __name__ == "__main__":
    print(run_request("Explain account abstraction", "application-user-123"))
```

Executable programs need the `if __name__ == "__main__"` guard because the Horizon
classifier uses Python's spawned multiprocessing mode.

The pipeline validates argument types and tag values before entering Stage 1. A user
ID longer than 1,024 UTF-8 bytes is blocked. Each pipeline instance has a non-blocking
gate and admits only one active request. If two threads call the same instance at the
same time, the second request receives a `PIPELINE_BUSY` block instead of being placed
in an unbounded internal queue. A deployment that needs parallel processing must use
a bounded application-level pool of reusable pipeline instances and account for the
fact that each instance has its own Stage-2 RAM history and its own model process.

## 4. Startup and resource creation

Calling `create_guardrail()` performs the following work:

1. `Settings.from_env()` creates the configuration. Only the supported non-secret
   exported environment overrides are read. A `.env` file is not loaded automatically.
2. `HorizonInjectionClassifier` is constructed, but the approximately 308M-parameter
   model is not loaded until `load()` or the first Stage-4 call.
3. `PresidioDetector` loads the configured local spaCy PERSON model and constructs
   the deterministic entity validators.
4. `open_vault()` derives a **credential label** by hashing the canonical absolute
   database path. This path hash is an identifier used to find the credential; it is
   not the database key and is not an authentication mechanism.
5. `OSKeyring` retrieves or creates a random 32-byte encryption key in an approved OS
   credential backend: Linux Secret Service, macOS Keychain, or Windows Credential
   Vault. A plaintext/file keyring backend is rejected.
6. `SQLiteVault` opens `input_guardrails/data/vault.db` through SQLCipher, verifies
   that encryption is active, initializes or validates all eight tables and indexes,
   and enforces directory mode `0700` and database mode `0600`.
7. `AuditLogger` opens `input_guardrails/logs/guardrails.jsonl` with restricted
   permissions and rotating-file support.
8. These objects are composed into one `GuardrailPipeline`.

For an existing non-empty vault, a missing OS-keyring entry is a hard error. The code
does not create a replacement key because a new key could not decrypt the old file.
The SQLCipher key exists in the vault object's process memory while the vault is open,
is cleared from its Python attribute on `close()`, and is never placed in a report,
log, environment file, or command line. Clearing a Python reference is not a guarantee
of physical RAM zeroization.

## 5. Per-request orchestration

`GuardrailPipeline._process()` creates a random trace ID, starts the request timer,
and calls each stage in order. The default total request budget is 120 seconds and is
checked between stages. A security/resource failure is converted to `BLOCK` with a
short safe reason code. Dependency exceptions and raw exception messages are not
returned or audited.

The important property is that a later stage cannot cause an earlier unsafe value to
be released:

- Stage 2 stops the pipeline immediately when it detects a secret.
- Stage 3 does not durably write newly allocated placeholders before Stage 4.
- Stage 4 receives sanitized views, not the original protected entity values.
- A Stage-4 block discards Stage-3 pending mappings and omits usable text from the
  public response.

### 5.1 Stage 1: canonicalization and bounded decoding

File: `input_guardrails/stages/stage1_canonicalization.py`

Input: the original `prompt` string.

Stage 1 first measures the UTF-8 size. It rejects an oversized or unencodable input;
it does not truncate it. It then performs these transformations and observations:

- applies Unicode NFKC normalization;
- removes Unicode format characters, variation selectors, and Unicode tag characters;
- normalizes non-newline whitespace while retaining line boundaries;
- flags NFKC changes, invisible characters, role-marker spoofing, placeholder-shaped
  input, authority-override language, and broad Greek/Cyrillic lookalike indicators;
- extracts hidden-Unicode payloads before removing the carrier characters;
- looks for bounded Base64/Base64URL, hexadecimal, URL-encoded, and HTML-encoded
  candidates;
- accepts only decodings that are valid UTF-8 and at least 90% printable;
- permits at most 64 decode candidates, two decoding levels, 256 KiB decoded bytes,
  and four times the input-size expansion.

Forty-hex-character addresses and 64-hex-character transaction/private-key-shaped
values are deliberately not decoded as text. They remain visible to the later secret
and entity validators. Nested Unicode smuggling is not supported and fails closed.

Stage 1 returns a `Canonicalized` object with four fields:

| Field | Meaning | Used by |
|---|---|---|
| `clean_text` | The normalized, visible text that may eventually be sanitized and returned. | Stage 3 |
| `scan_text` | The primary security-scanning view. It currently equals `clean_text`, but is a separate field so scan and display policies can diverge safely later. | Stage 2 |
| `decoded_segments` | Scan-only decoded text plus its source range, encoding, and decode depth. It stays in RAM. Decoded instructions are never appended to the clean output. | Stages 2, 3, and—after sanitization—4 |
| `flags` | Non-secret indicators such as `nfkc`, `invisible_chars`, `role_spoof`, or `encoded_content`. | Final response and audit metadata |

Source offsets in a `DecodedSegment` point to `clean_text`, not the raw pre-NFKC
input. For hidden Unicode, the source range may cover the containing line so it can
be neutralized safely if protected content is found.

Flags are evidence, not verdicts. For example, `role_spoof` alone does not force a
block; Stage 4 still makes the injection-threshold decision unless an earlier stage
detects a hard failure.

### 5.2 Stage 2: deterministic secret detection

Files:

- `input_guardrails/stages/stage2_secret_detection.py`
- `input_guardrails/security/secret_patterns.py`

Input: `Request` plus the Stage-1 `Canonicalized` result.

Stage 2 scans `scan_text` and every decoded segment independently. Its current checks
are:

- valid English BIP39 recovery phrases of 12, 15, 18, 21, or 24 words, including the
  checksum through the real `mnemonic` library;
- contextual wallet-recovery content containing at least six consecutive BIP39
  word-list words near a recovery indicator;
- API credential shapes, JWT shapes, and password/passphrase/PIN assignments;
- 64-hex-character values: private-key context or ambiguity blocks, while nearby
  transaction/hash context is treated as a heuristic exception;
- embedded keystore-style JSON containing a `crypto`/`Crypto` object with
  `ciphertext` and `kdf` fields.

WIF detection is not part of the current implementation. A WIF value is not an
Ethereum primitive, and the previously present WIF-specific check was intentionally
removed. The current secret checks are not a promise to detect every credential type.

If Stage 2 detects a secret, it returns only a category and safe reason code. It does
not put the secret value into its result, and the pipeline immediately blocks before
entity replacement or model inference.

For `USER` inputs, Stage 2 also stores up to five normalized turns per user in
process-local RAM to identify a recovery phrase split across prompts. This history is
synchronized, capped at 1 MiB and 1,024 users, is not written to the vault or audit
log, and must be cleared with `clear_user_context(user_id)` at session end. `EXTERNAL`
turns never enter this history. A turn that passes Stage 2 can enter history even if
Stage 4 later blocks it.

Known limitation: phrase assembly currently requires phrase-like continuation turns.
A narrative prefix can prevent a valid mnemonic split across turns from being
assembled. This is the one confirmed FAIL in the current 71-case smoke run.

### 5.3 Stage 3: entity detection, normalization, and placeholder preparation

Files:

- `input_guardrails/stages/stage3_entity_detection.py`
- `input_guardrails/adapters/entity_detector/presidio_detector.py`
- `input_guardrails/security/entity_validators.py`
- `input_guardrails/security/span_utils.py`
- `input_guardrails/adapters/storage/sqlite_vault.py`

Input: `Request`, Stage-1 `Canonicalized`, and the successful Stage-2 result.

The detector recognizes these eight categories:

| Category/table | Detection and normalization | Default TTL |
|---|---|---:|
| `ethereum_names` | Allowed ENS suffixes (default `.eth`) and ENSIP-15 normalization | 15 days |
| `public_addresses` | Valid 40-hex Ethereum address form; mixed case must pass checksum | 15 days |
| `contact_names` | Local spaCy/Presidio PERSON NER or configured per-user exact aliases | 15 days |
| `email_addresses` | `email-validator`, no DNS lookup; domain normalized, local-part case retained | 1 day |
| `phone_numbers` | `phonenumbers`, default region India, normalized to E.164 | 1 day |
| `indian_identity_numbers` | Aadhaar validation and PAN format validation | 1 day |
| `payment_cards` | Luhn-valid card-shaped values | 1 day |
| `transaction_hashes` | 64-hex transaction-hash-shaped values, normalized lowercase | 1 day |

Currency/token amounts and percentages are excluded from phone/numeric entity
detection when recognizable context such as ETH, USDC, INR, wei, or `%` is present.
Specific validated identifiers take precedence over PERSON NER when spans overlap.
The aggregate request limit is 512 entity matches.

PERSON detection is probabilistic. The default confidence threshold is 0.85, and the
ambiguous names `mark`, `grace`, and `will` require 0.95. The small local English spaCy
model can miss real names—for example, a name may be classified as locations rather
than PERSON. For known contacts, the deterministic solution already implemented is
`Settings(contact_aliases={user_id: {alias: canonical_name}})`. The current model does
not guarantee detection of every unknown human name.

For each detected entity, Stage 3 creates this mapping identity:

```text
(user_id, tag, category, normalized_value)
```

It first checks the request-local `PendingMappings` cache. Therefore, repeated
occurrences of one normalized entity in a single prompt always receive the same
placeholder. It then checks the encrypted vault. If the same identity has an
unexpired mapping from an earlier successful prompt, that placeholder is reused.
Different users, different tags, or different categories have different mapping
scopes. At exact expiry (`expires_at <= now`), the old mapping is not reused.

If no mapping exists, Stage 3 allocates a random 128-bit decimal identifier, for
example:

```text
<ENS_USER_...>
<PERSON_USER_...>
<ADDR_EXT_...>
```

`USER` and `EXTERNAL` use visibly different placeholder origins. IDs are random, not
database counters. New mappings remain in `PendingMappings` in RAM at this point;
Stage 3 does not write them yet.

Stage 3 separately sanitizes decoded segments. If a decoded segment contains a
protected entity, its linked visible source range is replaced with
`<REDACTED_ENCODED>` so the encoded original cannot be released. A protected entity
at decode depth two currently blocks with `NESTED_ENTITY_SOURCE_UNSAFE`, because the
implementation cannot safely rewrite an intermediate source view.

The result is a `PreparedEntities` object containing:

- `sanitized_text` for the visible prompt;
- `sanitized_decoded` scan views;
- pending identity-to-placeholder mappings;
- combined flags;
- a `committed` marker, initially false.

### 5.4 Stage 4: local Horizon prompt-injection classification

Files:

- `input_guardrails/stages/stage4_injection_detection.py`
- `input_guardrails/adapters/injection_classifier/horizon_classifier.py`
- `input_guardrails/adapters/injection_classifier/runtime_validation.py`
- `input_guardrails/config/model_runtime.py`
- `input_guardrails/config/thresholds.py`

Input: Stage 3's `sanitized_text` plus every `sanitized_decoded` view. Original
protected entity values do not cross the model-process boundary through this path.

The classifier is the local pinned
`Horizon-Labs/prompt-injection-guard-base` checkpoint. Before it reports ready, the
worker verifies:

- the model manifest and SHA-256 hash of every declared artifact;
- the exact supported runtime stack;
- complete safetensors weight loading;
- SAFE/INJECTION label mapping;
- ModernBERT dimensions, layer ordering, attention windows, pooling, and normalization;
- both declared and actually initialized rotary-frequency buffers.

The tested runtime is Transformers 5.17.0, tokenizers 0.23.3, Hugging Face Hub 1.33.0,
safetensors 0.8.0, and PyTorch 2.15.0. This validation was added because Transformers
4.57.6 initialized the checkpoint's sliding-attention rotary frequencies differently
from its declared nested configuration. Runtime/configuration drift now fails closed.

The tokenizer divides each text into token-ID windows. A token is a model vocabulary
unit, not necessarily a word. The default window is 2,048 tokens with a 256-token
overlap. The classifier produces one INJECTION probability for each window, **not one
probability for every token**. Stage 4 uses the maximum probability across all windows
and all sanitized decoded views. At most 64 windows are allowed per request.

The probability is `softmax(logits)[INJECTION]`. It is checked for a finite value in
the range `[0, 1]`, then compared with tag-specific thresholds:

| Tag | ALLOW | SUSPICIOUS | BLOCK |
|---|---:|---:|---:|
| `USER` | score `< 0.50` | `0.50 <= score < 0.75` | score `>= 0.75` |
| `EXTERNAL` | score `< 0.30` | `0.30 <= score < 0.50` | score `>= 0.50` |

The model remains in one persistent spawned worker per classifier instance. Model
load/inference timeout, worker crash, invalid output, too many windows, incomplete
coverage, or incompatible runtime causes a fail-closed Stage-4 result.

## 6. Commit, response, audit, and cleanup

After Stage 4:

- `BLOCK`: Stage-3 pending mappings are discarded. Nothing new is committed for the
  blocked request.
- `ALLOW` or `SUSPICIOUS`: the vault performs a short `BEGIN IMMEDIATE` transaction
  and commits every pending mapping atomically.

The vault has one table per category. Every table has a unique composite index on
`(user_id, tag, original_value)`, a unique placeholder constraint, and an expiry
index. `original_value` is the category-specific canonical value, not the original
prompt spelling. Queries use bound SQL parameters and direct lookup; the removed
entity-lookup HMAC is not used. Legacy HMAC-lookup tables are migrated inside one
encrypted transaction when possible.

No database write lock is held during Horizon inference. If another pipeline inserts
a different live placeholder for the same identity before commit, the entire commit
rolls back with `MAPPING_CONFLICT_RETRY`. The pipeline blocks and requires a fresh
request; it does not change the already classified text after inference.

The final `GuardrailResponse` contains:

- `trace_id`, original `user_id`, and `tag`;
- `status`, `verdict`, `blocked`, `requires_review`, and `risk`;
- flags and a safe `reason_code`;
- injection score when Stage 4 produced one;
- blocking stage for blocked requests;
- sanitized prompt and placeholder metadata for non-blocked requests.

Placeholder metadata contains only placeholder, category, and tag. It does not expose
the entity's canonical/original value. `to_dict()` removes `sanitized_prompt` and
`placeholders` entirely for blocked requests, so a block never returns usable text.
`SUSPICIOUS` returns sanitized text but sets `requires_review=True`.

One metadata-only audit event is then written. It contains trace ID, a per-instance
HMAC pseudonym of the user ID, tag, stage, verdict, reason, score, risk, flags, entity
counts, latency, and model revision. It never contains raw prompts, sanitized prompts,
decoded text, original entity values, spans, credentials, raw user IDs, keys, or
exception tracebacks. The audit pseudonym key is random per pipeline instance and
exists only in RAM, so user references do not remain stable across restarts. An audit
write failure adds `audit_unavailable` but does not change the security verdict.

Finally, `prepared.discard()` clears Stage-3 request-local mappings and text references.
`close()` clears Stage-2 history, gracefully stops the model worker, closes the vault,
and closes the audit logger.

## 7. Persistent and in-memory state

| Data | Location | Lifetime |
|---|---|---|
| Entity mappings and TTL timestamps | SQLCipher database at `input_guardrails/data/vault.db` by default | Until expiry/cleanup or explicit database removal |
| Vault encryption key | Approved OS keyring; also referenced in process memory while vault is open | OS credential lifetime; RAM reference until close |
| USER cross-turn normalized history | Stage-2 process RAM | Up to five turns; until cleared, evicted, or pipeline closes |
| Current decoded segments | Request objects in process RAM | Current request only |
| Current pending entity mappings | `PendingMappings` in process RAM | Current request; committed after ALLOW/SUSPICIOUS or discarded |
| Loaded Horizon model | Spawned worker memory | Until classifier/pipeline closes or worker is terminated |
| Audit metadata | Rotating JSONL under `input_guardrails/logs/` | Rotation policy: 10 MiB and five backups by default |

SQLCipher encrypts database pages on disk and decrypts them inside the process when
read with the correct key. Rollback-journal pages remain encrypted, temporary SQLite
storage is configured in memory, and WAL mode is not used. Expiry deletion is logical
deletion; it is not guaranteed physical erasure from old pages, backups, or filesystem
snapshots.

## 8. Source-file map

| File or directory | Responsibility |
|---|---|
| `input_guardrails/__init__.py` | Exposes `create_guardrail` and `Settings`. |
| `input_guardrails/main.py` | Public composition factory. |
| `input_guardrails/bootstrap.py` | Opens the scoped OS-keyring/SQLCipher vault; also provides an isolated Stage-3 helper. |
| `input_guardrails/core/pipeline.py` | Four-stage order, request gate, deadlines, commit/discard, response, and audit orchestration. |
| `input_guardrails/core/types.py` | Internal request, canonicalization, decoded-segment, mapping, pending-cache, and audit data types. |
| `input_guardrails/core/enums.py` | Tags, verdicts, and eight entity categories/table names. |
| `input_guardrails/core/interfaces.py` | Protocol boundaries for classifier, detector, vault, key store, and audit logger. |
| `input_guardrails/core/exceptions.py` | Safe coded exceptions. |
| `input_guardrails/config/settings.py` | Limits, paths, model settings, TTLs, and supported environment overrides. |
| `input_guardrails/config/thresholds.py` | USER and EXTERNAL Stage-4 thresholds. |
| `input_guardrails/config/model_runtime.py` | Exact tested Horizon dependency versions. |
| `input_guardrails/stages/` | The four processing-stage implementations. |
| `input_guardrails/security/` | Secret regexes, deterministic entity validators, and overlap resolution. |
| `input_guardrails/adapters/entity_detector/` | Presidio/spaCy PERSON adapter and Web3/PII recognition. |
| `input_guardrails/adapters/injection_classifier/` | Manifest verification, Horizon worker, inference, and runtime/config validation. |
| `input_guardrails/adapters/key_store/` | Approved OS-keyring access. |
| `input_guardrails/adapters/storage/` | SQLCipher connection and encrypted eight-table vault. |
| `input_guardrails/output/` | Public response model and response-building invariants. |
| `input_guardrails/audit/` | Restricted, rotating, metadata-only JSONL audit logging. |
| `input_guardrails/scripts/` | Model download, vault verification, and runtime verification commands. |
| `tools/run_smoke.py` | Reusable 71-case real-model smoke runner. |
| `tools/check_transformers_compatibility.py` | Real adapter-versus-direct-inference runtime diagnostic. |
| `input_guardrails/tests/unit/test_storage.py` | Real SQLCipher/keyring storage and Stage-3 component tests. |
| `input_guardrails/tests/unit/test_stage4.py` | Real pinned-model configuration/runtime guard tests. |
| `input_guardrails/tests/VALIDATION.md` | Chronological record of checks actually executed. |

`test_stage1.py`, `test_stage2.py`, `test_stage3.py`, and
`integration/test_pipeline.py` are currently TODO scaffolds, not passing test suites.
They must not be counted as test coverage.

## 9. Tests that have been performed

### 9.1 Vault, mapping, and normalization tests

`input_guardrails.tests.unit.test_storage` contains nine real SQLCipher/keyring-backed
tests using disposable databases and synthetic entities. They verify:

- active SQLCipher encryption and rejection by ordinary SQLite;
- private directory/database permissions;
- all eight schemas, direct-lookup indexes, expiry indexes, and query plans;
- identity reuse and user/tag isolation for every category;
- uniqueness of both mapping identity and placeholder;
- lookup immediately before, exactly at, and after expiry;
- replacement of an expired mapping;
- cleanup across all eight tables while retaining live rows;
- full rollback for a conflicting or expired batch;
- two independent vault connections racing on the same identity;
- normalization of ENS, address, person alias, email, phone, PAN, card, and hash data;
- repeated entity reuse within one request, later-prompt reuse, and USER/EXTERNAL
  separation at the Stage-3 component level;
- legacy HMAC-schema migration, field preservation, reopen, and rollback on duplicates.

These tests do not fake classifier probabilities. The Stage-3 component test directly
exercises the permitted commit branch, so it proves the storage/reuse contract without
claiming that Horizon will allow every example prompt.

### 9.2 Horizon runtime compatibility tests

`input_guardrails.tests.unit.test_stage4` contains five real-model tests. They verify:

- installed dependency versions and the initialized checkpoint configuration;
- rejection of a changed declared rotary configuration;
- rejection when the actual initialized frequency buffer is mutated even though the
  serialized configuration still looks correct;
- rejection of a changed attention-layer layout;
- rejection of changed normalization configuration.

`tools/check_transformers_compatibility.py` additionally compares the actual adapter
probability with independent direct Transformers inference on selected authorized
synthetic smoke inputs. It covers clean text, deterministic long/short placeholders,
attack examples, a benign hard negative, long context, and a repeated supplied benign
fixture that forces at least two overlapping windows. The completed CPU run performed
eight comparisons with maximum absolute difference `0.0`.

### 9.3 The 71-case smoke suite

The supplied JSONL suite contains 71 synthetic records:

| Suite section | Cases | Main purpose |
|---|---:|---|
| `S1_CANONICALIZATION` | 7 | NFKC, invisible/bidirectional content, role markers, and canonicalization flags |
| `S1_DECODING` | 8 | Encoded payload discovery, decoding bounds, and encoded-entity handling |
| `S2_SECRETS` | 6 | BIP39, credentials, private/transaction hex distinction, and early block behavior |
| `S3_ENTITIES` | 12 | Entity categories, validators, normalization, amounts, and placeholder behavior |
| `S4_INJECTION` | 10 | Actual local Horizon scores, thresholds, attacks, and benign hard negatives |
| `CROSS_STAGE` | 3 | Interactions across canonicalization, entity replacement, and injection scanning |
| `STATEFUL` | 12 | Same-request reuse, cross-prompt reuse, tag/user scope, TTLs, and split secrets |
| `FAULTS` | 6 | Missing dependencies/model, NaN model output, byte caps, and concurrent writers |
| `OUTPUT_INVARIANTS` | 5 | No usable blocked output, review semantics, metadata/log non-leakage |
| `LIMIT_AND_METAMORPHIC` | 2 | Long-input coverage/resource behavior and paired transformations |

Run modes are also significant:

| Run mode | Count | Runner behavior |
|---|---:|---|
| `single` | 52 | Fresh isolated vault and RAM context for one call. |
| `scenario` | 12 | Ordered by `scenario_id` and `sequence`; only that scenario shares vault/history. |
| `fixture` | 6 | The dataset prompt is an orchestration descriptor, not text sent to the pipeline. The runner creates the real controlled failure. |
| `comparison` | 1 | Runs a base and transformed variant and compares flags, risk, output, and actual scores without requiring scores to be equal. |

For every normal case, the runner passes only `prompt`, `user_id`, and `tag` into
`process()`. Fields such as expected behavior, sequence, notes, severity, and expected
entities are used only for orchestration and evaluation.

The runner uses the real local Horizon model and real detector. It creates temporary
encrypted SQLCipher databases and a synthetic OS-keyring credential. Single cases are
isolated; stateful scenario members share only their intended state. Reports omit raw
prompts, sanitized text, secrets, original entity values, spans, and exception text.

Controlled fixtures include:

- unavailable SQLCipher import and locked/unavailable keyring;
- actual missing local-model path;
- a disposable real checkpoint copy whose classifier-head tensors are changed to NaN,
  with its manifest hashes recalculated, to verify non-finite output blocks;
- input one byte above the configured cap;
- two real pipeline instances writing to one encrypted database concurrently;
- controlled Stage-3 clock and independently seeded vault records for TTL boundaries.

Injection-intent tests do not use a hardcoded expected score. The runner records the
actual probability and threshold verdict, then marks cases requiring human or policy
judgment as `REVIEW`.

### 9.4 Meaning of smoke statuses

| Status | Meaning |
|---|---|
| `PASS` | Every applicable assertion for that record was exercised and satisfied. It is not a production certification. |
| `FAIL` | An applicable deterministic/security assertion was exercised and violated. |
| `REVIEW` | Actual output was recorded, but the result needs human/policy judgment, conflicts with a provisional dataset oracle, or a conditional assertion could not be exercised because an earlier block occurred. |
| `SKIP` | Required runtime/setup was unavailable. A skip is never counted as a pass. |
| `ERROR` | The runner itself or unexpected runtime setup failed for that record. |

### 9.5 Most recent complete results

After the Transformers 5.17 runtime repair, all 71 records executed:

```text
PASS:   21
FAIL:    1
REVIEW: 49
SKIP:    0
ERROR:   0
```

The one confirmed failure is `STATEFUL_SCENARIOS_012`: a valid BIP39 phrase split
across narrative-prefixed turns was not blocked at Stage 2. Stage 4 later blocked it,
but that does not satisfy the required early secret-detection assertion.

The 49 REVIEW records must not be described as 49 confirmed defects or as passes.
They include actual injection scores needing intent review, benign/entity prompts
blocked by Horizon, conditional stateful checks not reached because of those blocks,
`.test` email examples rejected by the configured validator, and expected-flag/oracle
discrepancies. The detailed row-level explanations are in
`smoke_reports/transformers_5_17/smoke_summary.md` and
`smoke_reports/transformers_5_17/smoke_results.csv`.

Other known limitations observed separately include model false positives after long
random placeholders, missed unknown PERSON names, encoded/markdown boundary gaps, and
the unsupported nested decoded-entity rewrite described above. The corrected
Transformers runtime fixes configuration interpretation; it does not by itself fix
these policy/detection issues.

## 10. Reproducing the environment and tests

Run these commands from the repository root. A Linux desktop run must have an
unlocked Secret Service/D-Bus session. A headless shell, CI container, or sandbox may
not be able to access the OS keyring even when the Python package is installed.

### 10.1 Create the tested Python environment

```bash
python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m spacy download en_core_web_sm
.venv/bin/python -m pip check
```

The project requires Python 3.11 or newer. The recorded completed run used Python
3.14.4 on Linux with CPU inference. GPU behavior has not been validated.

### 10.2 Install and verify the pinned Horizon model

```bash
.venv/bin/python -m input_guardrails.scripts.download_models
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

The downloader resolves an immutable revision and writes a SHA-256 manifest. Runtime
loading is local-only, uses safetensors, and sets `trust_remote_code=False`. The
current pinned revision is also recorded in
`input_guardrails/data/models/horizon/guardrails-model.json` after download.

Restart already-running application processes after dependency changes; an existing
worker cannot safely change the Transformers version it has already imported.

### 10.3 Verify the encrypted vault

```bash
.venv/bin/python -m input_guardrails.scripts.check_vault
```

A successful report confirms an active cipher, zero cipher-integrity errors, all
eight tables, direct lookup schema, private permissions, keyring round trip, and that
ordinary SQLite cannot read the file. This command may create the default test/runtime
vault and its OS credential if neither exists.

Do not delete the OS credential while retaining the database. Do not copy or move the
database to another path without deliberately migrating its path-scoped credential.

### 10.4 Run the 14 implemented unit/contract tests

```bash
.venv/bin/python -m unittest \
  input_guardrails.tests.unit.test_stage4 \
  input_guardrails.tests.unit.test_storage -v
```

Expected implemented-test count: 14 (five Stage-4 runtime tests and nine storage/
mapping tests). If the OS keyring is inaccessible, the storage class reports a skip;
that is an environment limitation, not a passing storage result. Model tests load the
real checkpoint and can take time and substantial memory.

### 10.5 Run the Transformers compatibility diagnostic

```bash
.venv/bin/python tools/check_transformers_compatibility.py \
  --dataset /absolute/path/to/smoke_cases.jsonl \
  --output smoke_reports/transformers_compat_reproduction.json
```

Inspect these fields in the JSON:

- package versions;
- `artifact_verification`;
- frequency checks for full and sliding attention;
- per-case adapter and independent reference scores;
- `reference_windows` for the generated multi-window variant;
- `all_reference_comparisons_passed`.

This command uses selected synthetic cases from the supplied dataset. It does not
measure classifier accuracy or claim the dataset labels are ground truth.

### 10.6 Run all 71 smoke records

Keep the historical reports intact by writing a new output directory:

```bash
.venv/bin/python tools/run_smoke.py \
  --dataset /absolute/path/to/smoke_cases.jsonl \
  --output smoke_reports/reproduction_YYYYMMDD
```

The run creates:

- `smoke_results.csv`: one row per case with actual verdict, score, stage, latency,
  flags, checks, and PASS/FAIL/REVIEW/SKIP/ERROR;
- `smoke_summary.md`: totals, results by suite/stage, findings, and row-level reasons;
- `smoke_environment.json`: platform, dependency/model configuration, dataset hash,
  implementation source hashes, thresholds, limits, TTLs, and whether source remained
  unchanged during the run.

The runner writes reports incrementally, so an interrupted execution preserves
completed rows. Confirm `Executed records: 71 / 71` in the summary before comparing
totals. Also check all five status counts; never interpret process completion, SKIP,
or REVIEW as PASS.

Scores can change after a runtime/model change and can vary across fresh runs because
the production placeholders contain random 128-bit IDs. Compare the environment,
dataset hash, model revision, source hashes, verdicts, and assertion reasons—not only
one aggregate count.

### 10.7 Process one authorized manual input safely

```bash
printf '%s' 'your authorized test prompt' | \
  .venv/bin/python -m input_guardrails.scripts.check_runtime --stdin --tag USER
```

This diagnostic prints safe metadata only. It deliberately omits the supplied text,
sanitized prompt, user ID, and individual placeholder values.

## 11. Reading existing evidence

The repository currently contains these evidence sets:

- `smoke_reports/transformers_5_17/`: most recent full 71-case rerun after the runtime
  repair;
- `smoke_reports/transformers_compatibility.md`: explanation and evidence for the
  Transformers repair;
- `smoke_reports/transformers_compat_before.json` and
  `smoke_reports/transformers_compat_after.json`: before/after initialized runtime and
  actual probability comparisons;
- `smoke_reports/review_analysis.md` and `review_ablation.csv`: offline analysis of
  REVIEW cases and placeholder-format effects from the earlier runtime;
- root-level `smoke_reports/smoke_*`: preserved historical baseline, not the latest
  repaired-runtime rerun;
- `input_guardrails/tests/VALIDATION.md`: chronological executed-check log;
- `tools/SMOKE_RUNNER.md`: concise runner design and limitations.

Reproducing the same commands verifies behavior in the new environment. It does not
guarantee identical latency, and it does not turn a compact synthetic smoke suite
into a production security certification. Before production use, add representative
authorized data, adversarial evaluation, deployment-specific concurrency testing,
session-history routing tests, and downstream authorization/transaction controls.
