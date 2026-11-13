# Input Guardrails v2: Implementation and Testing Guide

## 1. End-to-end flow

The calling application supplies:

```python
process(prompt_id, session_id, prompt, source, user_id)
```

`Request.validate()` in `core/types.py` validates the five values and converts source
to `USER` or `EXTERNAL`. `GuardrailPipeline.process()` checks identifier bounds and
acquires a non-blocking one-request gate.

```text
Request
  -> Stage 1 Canonicalization
  -> Stage 2 Secret detection
  -> Stage 3 Horizon injection classification
  -> Stage 4 Presidio/entity replacement + encrypted write
  -> GuardrailResponse + audit event
```

A Stage-2 secret block never reaches Horizon. A Stage-3 injection block never reaches
Presidio and never creates a mapping. Both ALLOW and SUSPICIOUS reach Stage 4;
SUSPICIOUS retains `requires_review=True`.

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

Stage 3 receives canonical text before placeholders exist:

```python
(canonical.scan_text, *decoded_segment_texts)
```

The persistent spawned worker verifies the pinned manifest, runtime versions, full
weight loading, label mapping, ModernBERT configuration, layer layout, attention
windows, normalization, and actual rotary-frequency buffers.

Each view is tokenized into at most 2,048-token windows with 256-token overlap. The
maximum INJECTION softmax probability across all windows/views becomes the request
score. No per-token probability is returned.

Thresholds:

```text
USER:     suspicious 0.50, block 0.75
EXTERNAL: suspicious 0.30, block 0.50
```

BLOCK raises `INJECTION_BLOCK`, retaining the actual score in the response. ALLOW and
SUSPICIOUS continue to Stage 4.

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

ENS uses ENSIP-15 and allowed suffixes. Mixed-case addresses require checksum.
Phones normalize to E.164. Emails normalize without DNS. Contact names use local
PERSON NER or configured per-user aliases. Generic numbers normalize exact decimal
values and run last.

Span priority prevents duplicate matching:

```text
ENS -> email -> address -> hash -> phone -> contact -> number
```

Stage 4 builds ordered mapping identities from clean text and decoded segments. It
rejects unsafe nested/source relationships before storage. Then `vault.resolve()`
atomically reuses or allocates every mapping. The returned names are inserted into
visible/decoded views; encoded protected sources become `<REDACTED_ENCODED>`.

Example:

```text
Send 5 ETH to alice.eth and 10 USDC to bob.eth

Send <Number1> ETH to <Eth_name1> and <Number2> USDC to <Eth_name2>
```

Every category has an independent counter. Repeated normalized values share one
placeholder. A new prompt ID resets all counters to 1.

## 7. Vault schema

`SQLiteVault` uses schema version 2 and exactly two tables.

```text
web3_placeholders:
  ethereum_name, public_address, transaction_hash

personal_placeholders:
  number, phone_number, contact_name, email_id
```

Columns:

```text
id, user_id, session_id, prompt_id, source,
placeholder_name, placeholder_value, tag, created_at
```

Two unique composite indexes per table enforce one placeholder name and one normalized
value inside `(user_id, session_id, prompt_id, source, tag)`.

`BEGIN IMMEDIATE` serializes prompt allocation across independent connections. The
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
| `adapters/storage/` | SQLCipher v2 vault |
| `adapters/key_store/` | Approved OS keyring |
| `output/` | Response and safe explanations |
| `audit/` | Metadata-only JSONL logging |

## 11. Tests performed

### Implemented test suite

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

Result: 18 passed.

Coverage includes:

- Stage-3 block before entity detection/storage;
- SUSPICIOUS continuation and persistence;
- five response identifiers and safe block reason;
- real Horizon safe/injection end-to-end paths;
- five real model runtime/configuration drift checks;
- all seven real detector categories;
- number overlap prevention;
- repeated normalized value reuse;
- two-table SQLCipher schema, indexes, encryption, and permissions;
- per-category indexing, prompt reset, user/session/source isolation;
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
version 2, exactly two tables, `0600`/`0700` permissions, keyring round trip, and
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

1. Install dependencies and the local spaCy model.
2. Download/verify the pinned Horizon artifacts.
3. Run `check_vault` under an unlocked OS-keyring session.
4. Run unittest discovery.
5. Run the 71-case suite into a new output directory.
6. Confirm all status counts, model revision, dataset/source hashes, and environment.

SKIP and REVIEW must never be counted as PASS. Passing these tests is not production
certification or downstream authorization.
