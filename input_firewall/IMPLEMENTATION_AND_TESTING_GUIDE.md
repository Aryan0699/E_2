# Input Guardrails v0.4: Implementation and Testing Guide

**Implementation version:** 0.4.0

**Pipeline order:** canonicalization -> secret detection -> injection classification -> entity replacement

This guide describes the current implementation. It does not describe the earlier
design in which entity replacement ran before injection classification.

## 1. End-to-end flow

The calling application supplies:

```python
process(prompt_id, session_id, prompt, source, user_id)
```

| Field | Meaning | Important behavior |
|---|---|---|
| `prompt_id` | ID of this logical prompt | Stored as origin/audit metadata; changing it does not reset session placeholder counters |
| `session_id` | Conversation/session boundary | Separates Stage-2 cross-turn history and vault mappings |
| `prompt` | Untrusted text to inspect | The only field passed through the four content stages |
| `source` | Exactly `USER` or `EXTERNAL` | Selects injection thresholds; EXTERNAL text is excluded from split-secret history |
| `user_id` | Application user boundary | Separates history, aliases, and vault mappings |

The caller supplies stable IDs. The pipeline does not authenticate them or establish
ownership; those checks remain the calling application's responsibility.

`Request.validate()` in `core/types.py` validates the five values and converts source
to `USER` or `EXTERNAL`. `GuardrailPipeline.process()` checks identifier bounds and
acquires a non-blocking one-request gate.

```text
Request
  -> Stage 1 Canonicalization
  -> Stage 2 Secret detection
  -> Stage 4 Presidio/entity detection + temporary masking (no write)
  -> Stage 3 Horizon classification of masked views
  -> Stage 4 indexed replacement + encrypted write, only for ALLOW/SUSPICIOUS
  -> GuardrailResponse + audit event
```

A Stage-2 secret block never reaches Horizon. A Stage-3 injection block follows
entity detection but never creates a mapping. Both ALLOW and SUSPICIOUS reach the commit;
SUSPICIOUS retains `requires_review=True`.

| Result point | What happens next | Vault write |
|---|---|---|
| API validation or busy-instance failure | Return BLOCK with a safe reason | No |
| Stage 1 failure/limit | Return BLOCK | No |
| Stage 2 detects a secret or fails | Return BLOCK; Horizon is not called | No |
| Stage 4 preparation fails | Return BLOCK before classification | No |
| Stage 3 returns BLOCK or fails | Return BLOCK with score and detected tags in logs | No |
| Stage 3 returns SUSPICIOUS | Commit mappings and mark the response for review | Yes, if commit succeeds |
| Stage 3 returns ALLOW | Commit mappings | Yes, if entities exist |
| Stage 4 commit fails | Roll back its transaction and return BLOCK | No partial write |

The gate belongs to one `GuardrailPipeline` object. It prevents two threads from
processing on that same object at once and returns `PIPELINE_BUSY` immediately. It
does not block separate pipeline instances or processes. SQLCipher transactions
independently serialize allocation when multiple instances share a vault.

## 2. Startup

`create_guardrail()` in `main.py` composes:

1. `Settings`, including model/database/log paths and resource limits;
2. `HorizonInjectionClassifier`, loaded lazily unless warmed explicitly;
3. `PresidioDetector`, using the local spaCy PERSON model;
4. `SQLiteVault`, opened through SQLCipher with an OS-keyring key;
5. `AuditLogger`, writing restricted metadata-only JSONL;
6. `GuardrailPipeline`, which owns the four stages.

`bootstrap.open_vault()` hashes the absolute database path to create an OS-keyring
account label. This hash is not an encryption key. `OSKeyring` creates/retrieves a
random 32-byte key only through Linux Secret Service, macOS Keychain, or Windows
Credential Vault. A missing key for an existing non-empty database is an error.

On first creation, the keyring generates and stores the key, SQLCipher creates the
database, and schema version 4 is initialized. On later starts, the key is read from
the OS keyring and supplied to SQLCipher. SQLCipher encrypts pages when writing and
decrypts them inside the running process when reading. Key bytes remain referenced by
the vault object while its connection is open and are cleared by `close()`.

The path hash is only a deterministic keyring account name. Knowing it does not grant
keyring access; OS credential-store permissions still apply. Entity mappings do not
use HMAC lookup. They use parameterized direct equality lookups protected by the
encrypted database and composite unique constraints.

The default v2 database is `input_guardrails/data/vault_v2.db`, separate from the
incompatible v1 vault.

## 3. Stage 1 — canonicalization

File: `stages/stage1_canonicalization.py`.

Input: original `prompt`.

Processing:

- reject input over 65,536 UTF-8 bytes;
- apply NFKC;
- remove configured invisible format/tag/variation characters;
- normalize non-newline whitespace;
- flag NFKC, invisibles, role spoofing, placeholder spoofing, authority claims, and
  broad Greek/Cyrillic lookalikes;
- inspect supported hidden Unicode before removing it;
- discover bounded Base64/Base64URL, hexadecimal, URL, and HTML decodings;
- retain decoded source ranges in RAM.

Output:

```python
Canonicalized(
    clean_text,
    scan_text,
    decoded_segments,
    flags,
)
```

`scan_text` currently equals `clean_text`. Decoded text is never appended to visible
output.

| Field | Contents | Consumers |
|---|---|---|
| `clean_text` | Normalized visible prompt with hidden formatting removed | Stage 4 and final sanitized output |
| `scan_text` | Security-scanning view; currently identical to `clean_text` | Stages 2 and 3 |
| `decoded_segments` | Bounded decoded payloads with source offsets, encoding, and depth | Stages 2, 3, and 4 |
| `flags` | Observations such as `nfkc`, `encoded_content`, or `role_spoof` | Response and metadata-only audit |

These fields live only in request memory. Decoded segments are independently scanned
for secrets and injection. If a decoded segment contains a Stage-4 entity, its visible
encoded source becomes `<REDACTED_ENCODED>`; inserting a normal placeholder into an
encoded string would produce a misleading representation.

## 4. Stage 2 — secret detection

Files: `stages/stage2_secret_detection.py` and `security/secret_patterns.py`.

Stage 2 scans `scan_text` and every decoded segment for valid BIP39 phrases,
contextual recovery content, API/JWT/password credentials, keystore JSON, and private
or ambiguous 64-hex values.

When a secret is found, only a category and safe reason code are returned. The value
itself is not placed in a result or log.

USER history is now keyed by `(user_id, session_id)`, not only user ID. It stores up
to five normalized turns in bounded process RAM. `clear_user_context(user_id,
session_id)` clears one session; omitting session ID clears all sessions for the user.
EXTERNAL inputs never enter history.

The known narrative-prefix split-mnemonic gap remains and is documented by the one
current smoke FAIL.

## 5. Stage 3 — Horizon injection classification

Files:

- `stages/stage3_injection_detection.py`;
- `adapters/injection_classifier/horizon_classifier.py`;
- `adapters/injection_classifier/runtime_validation.py`.

Stage 3 receives temporary category-masked text, including decoded views:

```python
(entity_plan.classifier_views)
```

The persistent spawned worker verifies the pinned manifest, runtime versions, full
weight loading, label mapping, ModernBERT configuration, layer layout, attention
windows, normalization, and actual rotary-frequency buffers.

Each view is tokenized into at most 2,048-token windows with 256-token overlap. The
maximum INJECTION softmax probability across all windows/views becomes the request
score. No per-token probability is returned.

The temporary markers contain category names but no entity values or session indexes.
Surrounding instructions remain visible to the classifier. The final indexed names
are allocated only after the model accepts the prompt.

Thresholds:

```text
USER:     suspicious 0.50, block 1.00 (disabled)
EXTERNAL: suspicious 0.30, block 1.00 (disabled)
```

When a blocking threshold below `1.0` is configured, BLOCK raises
`INJECTION_BLOCK`, retaining the actual score in the response. ALLOW and
SUSPICIOUS continue to the Stage-4 commit.

## 6. Stage 4 — entity replacement

Files:

- `stages/stage4_entity_replacement.py`;
- `adapters/entity_detector/presidio_detector.py`;
- `security/span_utils.py`;
- `adapters/storage/sqlite_vault.py`.

The real detector recognizes:

```text
ethereum_name
contact_name
phone_number
email_id
public_address
transaction_hash
number
```

| Category tag | Placeholder format | Vault table |
|---|---|---|
| `ethereum_name` | `<Placeholder_Eth_name1>` | `web3_placeholders` |
| `public_address` | `<Placeholder_Public_address1>` | `web3_placeholders` |
| `transaction_hash` | `<Placeholder_Transaction_hash1>` | `web3_placeholders` |
| `contact_name` | `<Placeholder_Contact_name1>` | `personal_placeholders` |
| `phone_number` | `<Placeholder_Phone_number1>` | `personal_placeholders` |
| `email_id` | `<Placeholder_Email_id1>` | `personal_placeholders` |
| `number` | `<Placeholder_Number1>` | `personal_placeholders` |

ENS uses ENSIP-15 and allowed suffixes. Mixed-case addresses require checksum.
Phones normalize to E.164. Emails normalize without DNS. Contact names use local
PERSON NER or configured per-user aliases. Generic numbers normalize exact decimal
values and run last.

Span priority prevents duplicate matching:

```text
ENS -> email -> address -> hash -> phone -> contact -> number
```

Stage-4 preparation builds ordered mapping identities from clean text and decoded
segments, rejects unsafe nested/source relationships, and masks each detected span
without storage. After Stage 3 returns ALLOW or SUSPICIOUS, `vault.resolve()` atomically
reuses or allocates every mapping. The returned names are inserted into visible/decoded
views; encoded protected sources become `<REDACTED_ENCODED>`.

Example:

```text
Send 5 ETH to alice.eth and 10 USDC to bob.eth

Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Eth_name2>
```

Every category has an independent counter. Repeated normalized values share one
placeholder within the complete session scope. A new prompt ID continues all counters
when the user, session, and source are unchanged. Schema v4 intentionally provides
cross-prompt placeholder reuse and has no TTL-based reuse.

Persistence happens only in the Stage-4 commit, after Stage 3 returns ALLOW or
SUSPICIOUS. Rejected prompts do not allocate indexes or write mappings.
`vault.resolve()` commits all mappings atomically before the successful response is
built. Any detection, allocation, insertion, or commit failure blocks the request and
does not return partially sanitized output.

## 7. Vault schema

`SQLiteVault` uses schema version 4. The two Stage-4 mapping tables remain, and a
third encrypted table stores tool-resolution mappings.

```text
web3_placeholders:
  ethereum_name, public_address, transaction_hash

personal_placeholders:
  number, phone_number, contact_name, email_id

tool_resolutions:
  source placeholder -> <ResolvedN> -> trusted resolved value
```

Stage-4 mapping table columns:

```text
id, user_id, session_id, prompt_id, source,
placeholder_name, placeholder_value, tag, created_at
```

`tool_resolutions` columns are:

```text
id, user_id, session_id, source, source_placeholder,
resolved_placeholder, resolved_value, tag, resolver, created_at
```

Two unique composite indexes on each Stage-4 mapping table enforce one placeholder
name and one normalized value inside `(user_id, session_id, source, tag)`.
The resolution table similarly makes source and resolved placeholders unique inside
`(user_id, session_id, source)`.

The normalized value is queried directly with bound SQL parameters. Equal values in
different scopes do not collide, and each table constrains tags to its allowed
categories. Rows do not expire automatically in schema v4; retention and deletion
require an explicit application policy.

`BEGIN IMMEDIATE` serializes session allocation across independent connections. The
transaction reads existing values, finds the maximum index for each category, inserts
missing rows, and returns the canonical mappings. Concurrent retries therefore return
the same stored name.

SQLCipher encrypts database/rollback pages. Temporary SQLite storage is in memory,
WAL is disabled, directory mode is `0700`, and database mode is `0600`.

## 8. Response and block reasons

The response includes trace/prompt/session/user IDs, source, status, verdict, review
flag, risk, flags, reason code, safe block explanation, injection score, and blocking
stage.

Non-blocked results also contain sanitized text and placeholder/tag metadata. Original
values are not returned. `to_dict()` removes sanitized text and placeholders for
BLOCK.

Safe messages come from `output/reasons.py`. Raw exception text, local paths,
dependency errors, entity originals, and secret values never cross the response
boundary.

Abbreviated ALLOW response:

```json
{
  "prompt_id": "prompt-42",
  "session_id": "session-7",
  "user_id": "user-3",
  "source": "USER",
  "status": "SUCCESS",
  "verdict": "ALLOW",
  "blocked": false,
  "requires_review": false,
  "reason_code": "SCAN_COMPLETE",
  "sanitized_prompt": "Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1>",
  "placeholders": [
    {"placeholder": "<Placeholder_Number1>", "tag": "number"},
    {"placeholder": "<Placeholder_Eth_name1>", "tag": "ethereum_name"}
  ]
}
```

The complete response also includes `trace_id`, `risk`, `flags`, `block_reason`,
`injection_score`, and `blocking_stage`. A BLOCK response retains `reason_code`, a
safe `block_reason`, and `blocking_stage`, but `to_dict()` removes `sanitized_prompt`
and `placeholders`. A SUSPICIOUS response is successful, includes sanitized output,
sets `requires_review=true`, and uses `INJECTION_REVIEW`.

## 9. Audit

`AuditLogger` writes:

- trace ID;
- HMAC-pseudonymous user, session, and prompt references;
- source, stage, verdict, reason, risk, and score;
- flags, category counts, duration, and model revision.

It never writes raw IDs, prompt/sanitized/decoded text, entity values, spans, secrets,
keys, or tracebacks. Audit failure adds `audit_unavailable` without changing the
security verdict.

## 10. File map

| Location | Responsibility |
|---|---|
| `main.py` | Public factory |
| `core/pipeline.py` | Five-field validation and four-stage orchestration |
| `core/types.py` | Request, stage, mapping, and audit types |
| `core/enums.py` | Sources, verdicts, categories, placeholder prefixes |
| `config/settings.py` | Limits and local paths |
| `config/thresholds.py` | Stage-3 source thresholds |
| `stages/stage1_canonicalization.py` | Unicode/decoding |
| `stages/stage2_secret_detection.py` | Secret and session-history checks |
| `stages/stage3_injection_detection.py` | Horizon score-to-verdict logic |
| `stages/stage4_entity_replacement.py` | Entity replacement and immediate persistence |
| `adapters/injection_classifier/` | Local verified model worker |
| `adapters/entity_detector/` | Presidio and deterministic validators |
| `adapters/storage/` | SQLCipher schema-v4 vault |
| `adapters/key_store/` | Approved OS keyring |
| `output/` | Response and safe explanations |
| `audit/` | Metadata-only JSONL logging |

## 11. Tests performed

### Implemented test suite

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

Run this suite in an environment with the pinned SQLCipher, Presidio, and model
dependencies installed. The dependency-free stage-order tests can also run with
`python3 -m unittest input_guardrails.tests.unit.test_reordered_pipeline`.

Coverage includes:

- Stage-4 detection before Stage 3, with no storage on a Stage-3 block;
- SUSPICIOUS continuation and persistence;
- five response identifiers and safe block reason;
- real Horizon safe/injection end-to-end paths;
- five real model runtime/configuration drift checks;
- all seven real detector categories;
- number overlap prevention;
- repeated normalized value reuse;
- three-table SQLCipher schema, indexes, encryption, and permissions;
- per-category indexing, cross-prompt reuse, and user/session/source isolation;
- constraint rejection and concurrent connection consistency;
- v1 schema rejection without modification.

The deterministic classifier used by three orchestration unit tests is test-only and
does not claim classifier accuracy. Two integration tests and the smoke runner use the
real local Horizon model.

### Real runtime checks

```bash
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

The completed vault check reported SQLCipher 4.20, zero integrity errors, schema
version 4, three expected tables, `0600`/`0700` permissions, keyring round trip, and
ordinary-SQLite rejection. Runtime initialization passed at pinned revision
`fc071c5754f8cf2edce9dc1d7fd3513ef9287007` with Transformers 5.17.0.

### Supplied 71-case compatibility run

```bash
.venv/bin/python tools/run_smoke.py \
  --dataset /absolute/path/to/smoke_cases.jsonl \
  --output smoke_reports/pipeline_v2
```

Result:

```text
PASS 33, FAIL 1, REVIEW 37, SKIP 0, ERROR 0
```

The supplied dataset was written for v1. The updated runner generates `prompt_id` from
the case ID and `session_id` from the scenario/case ID. It marks removed TTL,
cross-prompt placeholder, identity/card, and preserve-amount expectations REVIEW.
Injection cases record actual scores rather than using fabricated verdicts.

The one FAIL remains Stage-2 cross-turn mnemonic assembly. Full row-level results are
in `smoke_reports/pipeline_v2/`.

## 12. Reproduction

Run from the repository root and point testing at an isolated vault:

```bash
python3.11 -m venv .venv
.venv/bin/pip install -e .
.venv/bin/python -m spacy download en_core_web_sm

export INPUT_GUARDRAILS_DATABASE_PATH=/tmp/input_guardrails_reproduction/vault_v2.db
export INPUT_GUARDRAILS_LOG_PATH=/tmp/input_guardrails_reproduction/guardrails.jsonl

.venv/bin/python -m input_guardrails.scripts.check_runtime
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
.venv/bin/python tools/run_smoke.py \
  --dataset /absolute/path/to/smoke_cases.jsonl \
  --output /tmp/input_guardrails_reproduction/smoke
```

The local Horizon directory must already contain the pinned, manifest-checked model;
request handling does not silently download it. The OS keyring must be unlocked and
use an approved secure backend. A new isolated database path receives a separate
keyring account label and key.

For the supplied 71-case dataset, compare the generated CSV, summary, and environment
file with `smoke_reports/pipeline_v2/`. Check dataset hash, model revision,
thresholds, status counts, and source hashes before comparing individual rows.

SKIP and REVIEW must never be counted as PASS. Passing these tests is not production
certification or downstream authorization.
