# Input Guardrails v0.4: Implementation and Testing Guide

**Implementation version:** 0.4.0

**Pipeline order:** canonicalization -> secret detection (with seed-word review gate and phonebook matching) -> entity preparation and temporary masking -> injection classification -> vault commit (indexed replacement)

This guide describes the current implementation (re-verified 1 December 2026). Entity *detection* runs before injection classification so the classifier sees masked views; only the vault *write* (placeholder numbering) runs after it. The code-level reference, known issues and measured compute budget are in [`../docs/spec/firewall.md`](../docs/spec/firewall.md).

## 1. End-to-end flow

The calling application supplies:

```python
process(prompt_id, session_id, prompt, source, user_id, wallet_address=None,
        seed_review_approved=False, contact_names=())
```

| Field | Meaning | Important behavior |
|---|---|---|
| `prompt_id` | ID of this logical prompt | Used in response/audit; the six-column mapping table does not store it |
| `session_id` | Conversation/session boundary | Separates Stage-2 cross-turn history and vault mappings |
| `prompt` | Untrusted text to inspect | The only field passed through the four content stages |
| `source` | Exactly `USER` or `EXTERNAL` | Selects injection thresholds; EXTERNAL text is excluded from split-secret history |
| `user_id` | Application user boundary | Separates history, aliases, and vault mappings |
| `wallet_address` | Verified connected wallet | Stored with USER placeholder mappings when supplied; also used to detect that wallet's own private key |
| `seed_review_approved` | Set by the trusted host after the user confirmed the seed-word dialog | Skips only the BIP-39 phrase checks for that call |
| `contact_names` | Signed-in user's phonebook names | Whole-word matches become `contact_name` entities |

The caller supplies stable IDs. The pipeline does not authenticate them or establish
ownership; those checks remain the calling application's responsibility.

`Request.validate()` in `core/types.py` validates these values and converts source
to `USER` or `EXTERNAL`. `GuardrailPipeline.process()` checks identifier bounds and
acquires a non-blocking one-request gate.

```text
Request
  -> Stage 1 Canonicalization
  -> Stage 2 Secret detection
  -> Stage 3 Presidio/entity preparation + temporary masking (no write)
  -> Stage 4 Prompt Guard 2 classification of masked views
  -> Vault commit: indexed replacement + encrypted write, only for ALLOW/SUSPICIOUS
  -> GuardrailResponse + audit event
```

A Stage-2 secret block never reaches Prompt Guard 2. A Stage-4 injection block follows
entity detection but never creates a mapping. Both ALLOW and SUSPICIOUS reach the commit;
SUSPICIOUS retains `requires_review=True`.

| Result point | What happens next | Vault write |
|---|---|---|
| API validation or busy-instance failure | Return BLOCK with a safe reason | No |
| Stage 1 failure/limit | Return BLOCK | No |
| Stage 2 detects a secret or fails | Return BLOCK; Prompt Guard 2 is not called | No |
| USER text has 12 or more BIP-39 wordlist words and no approval | Return BLOCK `SEED_WORD_REVIEW_REQUIRED`; the core asks the user and re-runs approved | No |
| Stage 3 preparation fails | Return BLOCK before classification | No |
| Stage 4 returns BLOCK or fails | Return BLOCK with score and detected tags in logs | No |
| Stage 4 returns SUSPICIOUS | Commit mappings and mark the response for review | Yes, if commit succeeds |
| Stage 4 returns ALLOW | Commit mappings | Yes, if entities exist |
| Vault commit fails | Roll back its transaction and return BLOCK | No partial write |

The gate belongs to one `GuardrailPipeline` object. It prevents two threads from
processing on that same object at once and returns `PIPELINE_BUSY` immediately. It
does not block separate pipeline instances or processes. SQLCipher transactions
independently serialize allocation when multiple instances share a vault.

## 2. Startup

`create_guardrail()` in `main.py` composes:

1. `Settings`, including model/database/log paths and resource limits;
2. `PromptGuardClassifier`, loaded lazily unless warmed explicitly;
3. `PresidioDetector`, using the local spaCy PERSON model;
4. `SQLiteVault`, opened through SQLCipher with an OS-keyring key;
5. `AuditLogger`, writing restricted metadata-only JSONL;
6. `GuardrailPipeline`, which owns the four stages.

`bootstrap.open_vault()` hashes the absolute database path to create an OS-keyring
account label. This hash is not an encryption key. `OSKeyring` creates/retrieves a
random 32-byte key only through Linux Secret Service, macOS Keychain, or Windows
Credential Vault. A missing key for an existing non-empty database is an error.

On first creation, the keyring generates and stores the key, SQLCipher creates the
database, and schema version 10 is initialized. On later starts, the key is read from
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
| `clean_text` | Normalized visible prompt with hidden formatting removed | Stage 3 and final sanitized output |
| `scan_text` | Security-scanning view; currently identical to `clean_text` | Stages 2 and 3 |
| `decoded_segments` | Bounded decoded payloads with source offsets, encoding, and depth | Stages 2, 3, and 4 |
| `flags` | Observations such as `nfkc`, `encoded_content`, or `role_spoof` | Response and metadata-only audit |

These fields live only in request memory. Decoded segments are independently scanned
for secrets and injection. If a decoded segment contains a Stage-3 entity, its visible
encoded source becomes `<REDACTED_ENCODED>`; inserting a normal placeholder into an
encoded string would produce a misleading representation.

## 4. Stage 2 — secret detection

Files: `stages/stage2_secret_detection.py` and `security/secret_patterns.py`.

Stage 2 scans `scan_text` and every decoded segment for valid BIP39 phrases,
contextual recovery content, API/JWT/password credentials, keystore JSON, and private
or ambiguous 64-hex values. Before applying nearby transaction/private-key words,
each complete 64-hex candidate is converted locally to an EOA address with
`eth_keys`. A match with the verified connected wallet blocks as
`CONNECTED_WALLET_PRIVATE_KEY`; a nonmatch follows the existing context rule.

When a secret is found, only a category and safe reason code are returned. The value
itself is not placed in a result or log.

USER history is keyed by `(user_id, session_id)`. It stores up
to five normalized turns in bounded process RAM (global caps: 1,024 scopes and 1 MiB in total; the core never calls `clear_context`, so only a worker restart frees it). `clear_user_context(user_id,
session_id)` clears one session; omitting session ID clears all sessions for the user.
EXTERNAL inputs never enter history.

The known narrative-prefix split-mnemonic gap remains (the smoke case that tracked it is not reproducible from this repository).

Seed-word review gate: for USER text, the largest count over all views of tokens that are BIP-39 wordlist words (not necessarily adjacent) is compared with 12. At 12 or more and without `seed_review_approved`, Stage 2 stops with `SEED_WORD_REVIEW_REQUIRED`. With approval, only the phrase checks are skipped for that call; API keys, JWTs, password assignments, private-key-shaped hex and keystore JSON are still blocked, and EXTERNAL text can never be approved. Ordinary wallet English contains many wordlist words, so the gate can fire on normal prompts; an approved real recovery phrase is not masked (see `docs/spec/firewall.md` K-2/K-3).

## 5. Stage 3 — entity preparation and later vault commit

Files:

- `stages/stage3_entity_replacement.py`;
- `adapters/entity_detector/presidio_detector.py`;
- `security/span_utils.py`;
- `adapters/storage/sqlite_vault.py`.

The real detector recognizes:

```text
ethereum_name
contact_name
person_name
phone_number
email_id
public_address
unclassified_value
transaction_hash
number
```

| Category tag | Placeholder format | Vault table |
|---|---|---|
| `ethereum_name` | `<Placeholder_Eth_name1>` | `placeholders` |
| `public_address` | `<Placeholder_Public_address1>` | `placeholders` |
| `unclassified_value` | `<Placeholder_Unclassified_Value1>` | `placeholders` |
| `transaction_hash` | `<Placeholder_Transaction_hash1>` | `placeholders` |
| `contact_name` (phonebook) | `<Placeholder_ContactName1>` | `placeholders` |
| `person_name` (Gravitee/alias) | `<Placeholder_PersonName1>` | `placeholders` |
| `phone_number` | `<Placeholder_Phone_number1>` | `placeholders` |
| `email_id` | `<Placeholder_Email_id1>` | `placeholders` |
| `number` | `<Placeholder_Number1>` | `placeholders` |

ENS uses ENSIP-15 and allowed suffixes. Mixed-case addresses require checksum.
Phones normalize to E.164. Emails normalize without DNS. Verified contacts come
from the signed-in user's phonebook in Stage 2; Presidio PERSON and configured aliases
are unverified `person_name` values. Generic numbers normalize exact decimal
values and run last.

Span priority prevents duplicate matching:

```text
ENS -> email -> address -> unclassified -> hash -> phone -> contact -> person -> number
```

Stage-3 preparation builds ordered mapping identities from clean text and decoded
segments, rejects unsafe nested/source relationships, and masks each detected span
without storage. After Stage 4 returns ALLOW or SUSPICIOUS, `vault.resolve()` atomically
allocates every mapping. The returned names are inserted into visible/decoded
views; encoded protected sources become `<REDACTED_ENCODED>`.

Example:

```text
Send 5 ETH to alice.eth and 10 USDC to bob.eth

Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Eth_name2>
```

Every category has an independent counter per user and session. Repeated normalized
values within a request share a placeholder. Later prompts, including retries,
receive new names because the six-column table has no prompt ID.

Persistence happens only in the vault commit, after Stage 4 returns ALLOW or
SUSPICIOUS. Rejected prompts do not allocate indexes or write mappings.
`vault.resolve()` commits all mappings atomically before the successful response is
built. Any detection, allocation, insertion, or commit failure blocks the request and
does not return partially sanitized output.

## 6. Stage 4 — Llama Prompt Guard 2 classification

Files:

- `stages/stage4_injection_detection.py`;
- `adapters/injection_classifier/prompt_guard_classifier.py`;
- `adapters/injection_classifier/runtime_validation.py`.

Stage 4 receives temporary category-masked text, including decoded views:

```python
(entity_plan.classifier_views)
```

The persistent spawned worker verifies the pinned manifest, runtime versions, full
weight loading, label mapping, DeBERTa v2 configuration, and a two-class head.

Each view is tokenized into 512-token windows (510 content tokens) with 64-token overlap and no truncation; a request needing more than 64 windows in total is blocked (`MODEL_WINDOW_LIMIT`). The
maximum MALICIOUS softmax probability across all windows/views becomes the request
score. No per-token probability is returned.

The temporary markers contain category names but no entity values or session indexes.
Surrounding instructions remain visible to the classifier. The final indexed names
are allocated only after the model accepts the prompt.

Thresholds:

```text
USER:     suspicious 0.996, block 0.9996
EXTERNAL: suspicious 0.80, block 0.949
```

When a blocking threshold below `1.0` is configured, BLOCK raises
`INJECTION_BLOCK`, retaining the actual score in the response. ALLOW and
SUSPICIOUS continue to the vault commit.

## 7. Vault schema

`SQLiteVault` uses schema version 10. One six-column mapping table stores every
input-firewall and phonebook-resolved placeholder. The counter remains separate.

```text
placeholders:
  all nine input-firewall categories

session_placeholder_counters:
  next index per user, session, category

```

Stage-4 mapping table columns:

```text
user_id, session_id, wallet_address, source, placeholder, value
```

The mapping table primary key enforces one placeholder name per user and session.
USER rows store the lowercase authenticated wallet address; EXTERNAL rows store
NULL. Legacy USER rows migrate with an empty wallet address because v5 did not
store one. Legacy resolution rows migrate into `placeholders` before the old
table is removed.

The normalized value is stored directly with bound SQL parameters. Rows do not
expire automatically; retention and deletion require an explicit application policy.

`BEGIN IMMEDIATE` serializes session allocation across independent connections. The
transaction advances category counters, inserts mappings, and returns their names.
Concurrent retries receive distinct names.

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
| `core/pipeline.py` | Request validation, seed-word gate and four-stage orchestration |
| `core/types.py` | Request, stage, mapping, and audit types |
| `core/enums.py` | Sources, verdicts, categories, placeholder prefixes |
| `config/settings.py` | Limits and local paths |
| `config/thresholds.py` | Stage-4 source thresholds |
| `stages/stage1_canonicalization.py` | Unicode/decoding |
| `stages/stage2_secret_detection.py` | Secret and session-history checks |
| `stages/stage3_entity_replacement.py` | Entity preparation and post-classification vault commit |
| `stages/stage4_injection_detection.py` | Prompt Guard 2 score-to-verdict logic |
| `adapters/injection_classifier/` | Local verified model worker |
| `adapters/entity_detector/` | Presidio and deterministic validators |
| `adapters/storage/` | `IpcVault` (worker, asks core to commit) and `SQLiteVault` (standalone/test SQLCipher schema-v10 vault) |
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

- Stage-3 preparation before Stage 4, with no storage on a Stage-4 block;
- SUSPICIOUS continuation and persistence;
- five response identifiers and safe block reason;
- real Prompt Guard 2 safe/injection end-to-end paths;
- five real model runtime/configuration drift checks;
- all nine entity categories;
- number overlap prevention;
- repeated normalized value reuse;
- two-table SQLCipher schema (v10, with v5 migration), indexes, encryption, and permissions;
- per-category indexing, new names across prompts, and user/session isolation;
- constraint rejection and concurrent connection consistency;
- v4 schema rejection without modification;
- seed-word review and approval behaviour, connected-wallet key detection, phonebook name handling and live stage-progress events.

The deterministic classifier used by the orchestration unit tests is test-only and
does not claim classifier accuracy. Three integration tests use the real local Prompt Guard 2 model.

Observed 1 December 2026: **50 tests, all passed** in 18.5 s (`pytest` is not installed in the venv; use `unittest`). Stage 1 and Stage 2 have no dedicated unit tests.

### Real runtime checks

```bash
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

An earlier vault check reported SQLCipher 4.20, zero integrity errors, `0600`/`0700` permissions, keyring round trip, and
ordinary-SQLite rejection; it predates schema v10 (the current `check_vault` expects two tables and schema 10) and was **not re-run** for this revision because it opens the real OS keyring. The classifier runtime check was exercised by the real-model tests: Prompt Guard 2 at revision `a8ded8e697ce7c355e395a0df51f94adb4a2fd27` with Transformers 5.17.0 and torch 2.15.0+cpu loads and passes its configuration checks. An older Horizon checkpoint (`fc071c5...`) is still on disk but is no longer loaded by any code.

### Historical 71-case compatibility run (not reproducible here)

An earlier revision reported `PASS 33, FAIL 1, REVIEW 37, SKIP 0, ERROR 0` from a supplied
71-case v1 dataset using `tools/run_smoke.py` and `smoke_reports/pipeline_v2/`. Neither
the runner nor the reports exist in this repository, so the numbers cannot be verified
and are retained only as history. REVIEW and SKIP must never be counted as PASS.

### Compute and timing

Measured numbers (cold start, memory, per-stage latency, limits, timeouts) and the exact
reproduction harness are in [`../docs/spec/firewall.md`](../docs/spec/firewall.md)
section 10. Short summary: about 14 s cold start, about 1.5 GB resident, 0.12 s for a
short request and about 0.6 s per KiB of English prose in Stage 4 on a CPU-only laptop.

## 12. Reproduction

Run from the repository root and point testing at an isolated vault:

```bash
python3.11 -m venv .venv
.venv/bin/pip install -e .
# en_core_web_sm is installed from the wheel pinned in requirements.txt

export INPUT_GUARDRAILS_DATABASE_PATH=/tmp/input_guardrails_reproduction/vault_v2.db
export INPUT_GUARDRAILS_LOG_PATH=/tmp/input_guardrails_reproduction/guardrails.jsonl

.venv/bin/python -m input_guardrails.scripts.check_runtime
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

The local Prompt Guard 2 directory must already contain the manifest-checked model;
request handling does not silently download it. The OS keyring must be unlocked and
use an approved secure backend. A new isolated database path receives a separate
keyring account label and key.

Passing these tests is not production certification or downstream authorization.
