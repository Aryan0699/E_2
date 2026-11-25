# Input Guardrails Pipeline Specification

**Specification version:** 2.0

**Project version:** 0.4.0

**Status:** Implemented with one documented Stage-2 deviation
**Updated:** 23 November 2026

## 1. Scope

The pipeline MUST process input through exactly four ordered stages:

1. canonicalization and bounded decoding;
2. secret detection;
3. entity detection and temporary masking without storage;
4. local prompt-injection classification of masked views.

For ALLOW and SUSPICIOUS only, a final commit allocates indexed placeholders and
persists mappings atomically. This commit is part of Stage 4's completion.

It MUST NOT execute prompts, call a main LLM, authorize tools or wallets, or treat an
ALLOW verdict as downstream authorization.

## 2. Public contract

```python
process(prompt_id, session_id, prompt, source, user_id, wallet_address=None) -> GuardrailResponse
```

| Field | Requirement |
|---|---|
| `prompt_id` | Non-empty string, default maximum 1,024 UTF-8 bytes |
| `session_id` | Non-empty string, default maximum 1,024 UTF-8 bytes |
| `prompt` | String, default maximum 65,536 UTF-8 bytes |
| `source` | Exactly `USER` or `EXTERNAL` |
| `user_id` | Authenticated non-empty string, default maximum 1,024 UTF-8 bytes |
| `wallet_address` | Optional verified EVM address; core supplies it for authenticated chat |

The application MUST assign `source`; prompt text cannot change it. Invalid API types
MAY raise a safe `GuardrailError`. Security/runtime failures after validation MUST
fail closed.

Each pipeline instance MUST admit at most one active request. A simultaneous call to
the same instance MUST return `PIPELINE_BUSY`, not enter an unbounded queue.

## 3. Mandatory flow

```text
Validate five fields
    -> Stage 1
    -> Stage 2 (secret => BLOCK)
    -> Stage 4 prepare (detect and mask, no vault write)
    -> Stage 3 (injection BLOCK => BLOCK, no vault write)
    -> Stage 4 commit for ALLOW or SUSPICIOUS
    -> response and audit
```

SUSPICIOUS MUST continue through Stage 4, persist mappings, return sanitized text,
and set `requires_review=True`.

## 4. Stage 1 — canonicalization

Stage 1 MUST:

- enforce the input byte limit without truncating;
- apply Unicode NFKC;
- remove configured invisible format/tag/variation characters;
- inspect hidden Unicode before removing its carrier;
- preserve newlines and normalize other configured whitespace;
- report spoof indicators as flags, not standalone verdicts;
- create bounded scan-only candidates for Base64/Base64URL, hexadecimal text, URL
  encoding, HTML entities, and hidden Unicode;
- accept only valid UTF-8 and sufficiently printable decoded candidates;
- never append decoded instructions to clean output;
- fail closed if nested content cannot be inspected or source-linked safely.

Output:

```python
Canonicalized(clean_text, scan_text, decoded_segments, flags)
```

Default limits are 64 decode candidates, depth 2, 256 KiB decoded data, four-times
input expansion, and 90% printable text.

## 5. Stage 2 — secret detection

Stage 2 MUST scan `scan_text` and every decoded segment for:

- checksum-valid English BIP39 phrases of 12, 15, 18, 21, or 24 words;
- configured contextual recovery-word runs;
- configured API credentials and JWTs;
- password/passphrase/PIN assignments;
- keystore JSON structures;
- private or ambiguous 64-hex values.

A detected secret MUST block before Stage 3. Results and logs MUST NOT contain the
secret value.

USER history MUST be scoped by `(user_id, session_id)`, kept only in process RAM,
bounded to five turns/1,024 scopes/1 MiB by default, and clearable at session end.
EXTERNAL text MUST NOT enter history.

Known deviation: a valid BIP39 phrase split across narrative-prefixed turns may not
be assembled. This remains tracked by `STATEFUL_SCENARIOS_012`.

## 6. Stage 3 — Horizon injection classification

Stage 3 MUST receive the Stage-4 masked visible view plus every masked decoded view.
Unmasked surrounding instructions MUST remain visible. Stage 3 MUST run locally
using the pinned Horizon checkpoint.

The adapter MUST verify:

- immutable revision and SHA-256 model manifest;
- exact supported dependency versions;
- complete safetensors weight loading;
- SAFE/INJECTION labels;
- ModernBERT layout, attention windows, normalization, and initialized rotary
  frequency buffers;
- finite scores in `[0, 1]`.

Classification MUST cover the full input using overlapping token windows, default
2,048 tokens with 256 overlap and at most 64 aggregate windows. The final score MUST
be the maximum INJECTION softmax probability across every window and decoded view.

| Source | ALLOW | SUSPICIOUS | BLOCK |
|---|---:|---:|---:|
| USER | `< 0.50` | `>= 0.50` | Disabled at default `1.0` |
| EXTERNAL | `< 0.30` | `>= 0.30` | Disabled at default `1.0` |

The classifier blocks only when its configured blocking threshold is below
`1.0` and the score reaches that threshold. Other stages retain their BLOCK
behavior.

BLOCK MUST prevent the Stage-4 commit and all mapping writes. Timeout, crash,
incompatible runtime, incomplete coverage, or invalid output MUST also block at Stage 3.

## 7. Stage 4 — entity detection and replacement

Stage-4 preparation MUST run after Stage 2 and before Stage 3 for every prompt
that reaches classification. It MUST NOT write mappings or advance counters.
Stage-4 commit MUST run only for ALLOW and SUSPICIOUS.

### 7.1 Categories

| Tag | Placeholder form |
|---|---|
| `ethereum_name` | `<Placeholder_Eth_name1>` |
| `contact_name` | `<Placeholder_Contact_name1>` |
| `phone_number` | `<Placeholder_Phone_number1>` |
| `email_id` | `<Placeholder_Email_id1>` |
| `public_address` | `<Placeholder_Public_address1>` |
| `transaction_hash` | `<Placeholder_Transaction_hash1>` |
| `number` | `<Placeholder_Number1>` |

The detector MUST validate/normalize ENS names, Ethereum addresses, transaction
hashes, emails, and phones. Contact names MAY come from local PERSON NER or configured
per-user aliases. Generic numbers include integers, decimals, grouped values, signed
values, and monetary amounts.

Span precedence MUST be:

```text
ethereum_name -> email_id -> public_address -> transaction_hash
-> phone_number -> contact_name -> number
```

Therefore digits inside a higher-priority span MUST NOT also become generic numbers.

### 7.2 Session-scoped indexing

The mapping identity MUST be:

```text
(user_id, session_id, wallet_address, category, normalized_value)
```

Requirements:

- every category starts at index 1 for a new session scope;
- category counters are independent;
- repeated normalized values within one request use one placeholder and one row;
- retries allocate a new placeholder because prompt IDs are not stored;
- a new prompt ID continues each category counter;
- different users, sessions, and categories have separate counters;
- newly introduced values under an existing session continue from the stored maximum.

Encoded segments containing protected entities MUST be sanitized and their visible
source region replaced with `<REDACTED_ENCODED>`, or the request MUST block if the
source cannot be rewritten safely.

### 7.3 Persistence

All accepted mappings MUST be resolved and inserted atomically in the Stage-4 commit.
A storage, schema, constraint, or source-rewrite failure MUST block without returning
sanitized text. Rejected prompts MUST NOT write mappings or advance counters.

## 8. Encrypted vault schema v7

Default path: `input_guardrails/data/vault_v2.db`.

The vault MUST use SQLCipher with a random 32-byte key stored only in an approved OS
credential backend. Plain SQLite/key fallback is forbidden. Missing key material for
an existing database MUST fail closed.

One mapping table and one counter table are used:

```text
placeholders
session_placeholder_counters
```

The Stage-4 mapping table contains exactly:

```text
user_id
session_id
wallet_address
placeholder
value
```

Phonebook resolution writes new public-address placeholders to `placeholders`.
Existing version 6 resolution rows migrate into the same table.

The placeholder prefix identifies the category. USER rows carry the authenticated
wallet address; EXTERNAL rows have a NULL wallet address.

The primary key MUST enforce, within one user and session:

- one row per `placeholder` name. Equal values may receive new names on retries.

Allocation and resolution writes MUST use short `BEGIN IMMEDIATE` transactions so
concurrent connections return consistent mappings. Database mode MUST be `0600` and
its directory `0700` on supported POSIX systems. Ordinary SQLite MUST be unable to
read it.

Unambiguous v5 mappings are migrated atomically; duplicate names across old source
scopes fail closed. The historical `vault_v2.db` filename is retained for
path/keyring compatibility; `PRAGMA user_version` MUST equal 6 after opening.

## 9. Response contract

Responses contain:

```text
trace_id
prompt_id
session_id
user_id
source
status
verdict
blocked
requires_review
risk
flags
reason_code
block_reason
injection_score
blocking_stage
sanitized_prompt
placeholders
```

| Verdict | Sanitized output | Mapping write | Review |
|---|---|---|---|
| ALLOW | Required | Required when entities exist | No |
| SUSPICIOUS | Required | Required when entities exist | Required |
| BLOCK | Forbidden | Forbidden when classification rejects or any stage fails before commit | No |

A serialized BLOCK MUST omit `sanitized_prompt` and `placeholders`. Every BLOCK MUST
include a stable uppercase `reason_code`, safe human-readable `block_reason`, and
`blocking_stage`. Raw exceptions, originals, decoded text, spans, secrets, and keys
MUST NOT be returned.

Placeholder metadata MUST contain only `placeholder` and category `tag`.

## 10. Audit contract

Audit events MAY store trace ID, pseudonymous HMAC references for user/session/prompt,
source, stage, verdict, reason, score, risk, flags, category counts, duration, and
model revision.

They MUST NOT store prompt text, raw IDs, decoded text, original entities, secrets,
spans, placeholders paired with originals, keys, or exception tracebacks.

Audit failure MUST add `audit_unavailable` without changing the security verdict.

## 11. Safe block reasons

The implementation MUST map internal failures to controlled explanations. Examples:

| Code | Meaning |
|---|---|
| `VALID_BIP39` | Valid recovery phrase detected |
| `API_CREDENTIAL` | API credential detected |
| `PRIVATE_OR_AMBIGUOUS_HEX` | Private-key-shaped value detected |
| `INJECTION_BLOCK` | Stage-3 score crossed the blocking threshold |
| `MODEL_OUTPUT_INVALID` | Local model returned invalid output |
| `ENTITY_MATCH_LIMIT` | Entity bound exceeded |
| `PLACEHOLDER_STORAGE_FAILED` | Stage-4 mapping transaction failed |
| `VAULT_SCHEMA_UNSUPPORTED` | Incompatible encrypted schema |
| `PIPELINE_BUSY` | Instance already has an active request |

Unknown failures MUST use a generic fail-closed explanation rather than exception
text.

## 12. Acceptance tests

A conforming implementation MUST verify:

- five-field API validation and identifier limits;
- exact four-stage ordering;
- secret blocks before Horizon;
- injection blocks before Presidio/database writes;
- SUSPICIOUS continues through Stage 4 and requires review;
- all seven entity categories and overlap precedence;
- repeated-value deduplication within a request and independent per-category indexes;
- new names across prompts and user/session isolation;
- two SQLCipher tables, constraints, indexes, permissions, and ordinary-
  SQLite rejection;
- consistent concurrent allocation;
- safe block reasons and BLOCK output omission;
- real-model artifact/configuration validation and direct-inference parity;
- real-model end-to-end safe and injection paths;
- response/audit non-leakage.

Current implemented test result: 18 passed. Current 71-case v2 compatibility run:

```text
PASS:   33
FAIL:    1
REVIEW: 37
SKIP:    0
ERROR:   0
```

Legacy TTL, cross-prompt reuse, identity/card, and preserve-amount assertions are
REVIEW because they intentionally conflict with this v2 specification. The remaining
FAIL is the documented cross-turn BIP39 assembly gap.
