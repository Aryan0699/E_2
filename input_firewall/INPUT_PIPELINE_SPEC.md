# Input Guardrails Pipeline Specification

**Evidence update (4 December 2026):** The [4,047-case evaluation](eval/result_final/REPORT.md) and [554-case conformance rerun](eval/results_20261204_032327/conformance/results.json) are separate runs. The rerun recorded 487 PASS, 9 SOFT, 9 WRONG_REASON and 49 FAIL at rounded runtime thresholds. Historical test counts below, where present, refer to their dated runs.

**Specification version:** 2.0

**Project version:** 0.4.0

**Status:** Implemented with one documented Stage-2 deviation
**Updated:** 4 December 2026 (runtime classifier and thresholds aligned with the current configuration; see `docs/spec/firewall.md` for the dated code audit)

## 1. Scope

The pipeline MUST process input through exactly four ordered stages:

1. canonicalization and bounded decoding;
2. secret detection;
3. entity detection and temporary masking without storage;
4. local prompt-injection classification of masked views.

For ALLOW and SUSPICIOUS only, a final commit allocates indexed placeholders and
persists mappings atomically after Stage 4 accepts the input.

It MUST NOT execute prompts, call a main LLM, authorize tools or wallets, or treat an
ALLOW verdict as downstream authorization.

## 2. Public contract

```python
process(prompt_id, session_id, prompt, source, user_id, wallet_address=None,
        seed_review_approved=False, contact_names=()) -> GuardrailResponse
```

| Field | Requirement |
|---|---|
| `prompt_id` | Non-empty string, default maximum 1,024 UTF-8 bytes |
| `session_id` | Non-empty string, default maximum 1,024 UTF-8 bytes |
| `prompt` | String, default maximum 65,536 UTF-8 bytes |
| `source` | Exactly `USER` or `EXTERNAL` |
| `user_id` | Authenticated non-empty string, default maximum 1,024 UTF-8 bytes |
| `wallet_address` | Optional verified EVM address; core supplies it for authenticated chat |
| `seed_review_approved` | Optional boolean set by the trusted host only after the user confirmed a seed-word review for this prompt |
| `contact_names` | Optional list of non-blank phonebook names of the signed-in user (names only) |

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
    -> Stage 3 entity preparation (detect and mask, no vault write)
    -> Stage 4 prompt injection (BLOCK => BLOCK, no vault write)
    -> vault commit for ALLOW or SUSPICIOUS
    -> response and audit
```

SUSPICIOUS MUST continue through the vault commit, persist mappings, return sanitized text,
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

For each complete 64-hex candidate (bare, `0x`, or `0X`), Stage 2 MUST derive its
EOA address locally with `eth_keys` and compare it with the verified connected
wallet address when available. A match MUST block with `CONNECTED_WALLET_PRIVATE_KEY`
before transaction-context words are considered. Nonmatches and invalid private-key
scalars follow the existing private-context/transaction-context rule. A missing
`eth_keys` dependency fails startup. Raw candidates and derived addresses MUST NOT
appear in results, logs, or audit records.

A detected secret MUST block before Stage 3. Results and logs MUST NOT contain the
secret value.
After checking the original text for secrets, Stage 2 matches complete, case-insensitive
names from the current user's phonebook in the clean text and decoded views. It only
passes match positions and names in memory; it MUST NOT allocate vault counters.

USER history MUST be scoped by `(user_id, session_id)`, kept only in process RAM,
bounded to five turns/1,024 scopes/1 MiB by default, and clearable at session end.
EXTERNAL text MUST NOT enter history.

Seed-word review gate: for source `USER`, if the largest count over all views of tokens that are BIP-39 wordlist words (repeats counted, contiguity not required) is at least 12 and
`seed_review_approved` is not true, the pipeline MUST stop at Stage 2 with reason `SEED_WORD_REVIEW_REQUIRED` (BLOCK, no vault write) so the host can ask the user. With
approval and a count of at least 12, only the BIP-39 phrase checks (including cross-turn assembly) are skipped for that call; every other secret rule remains active.
EXTERNAL text MUST NOT be eligible for review or approval. Informative: ordinary wallet English contains many wordlist words, so the gate can fire on normal prompts.

Known deviation: a valid BIP39 phrase split across narrative-prefixed turns may not
be assembled. The historical `STATEFUL_SCENARIOS_012` smoke case that tracked this is not reproducible from this repository.

## 6. Stage 3 — entity detection and replacement

Stage-3 preparation MUST run after Stage 2 and before Stage 4 for every prompt
that reaches classification. It MUST NOT write mappings or advance counters.
Vault commit MUST run only for ALLOW and SUSPICIOUS.
Stage 3 MUST merge Stage 2 phonebook matches before its own PERSON matches, deduplicate
repeated names in one prompt, and avoid overlapping replacements.

### 6.1 Categories

| Tag | Placeholder form |
|---|---|
| `ethereum_name` | `<Placeholder_Eth_name1>` |
| `contact_name` (verified phonebook match) | `<Placeholder_ContactName1>` |
| `person_name` (Gravitee or configured alias) | `<Placeholder_PersonName1>` |
| `phone_number` | `<Placeholder_Phone_number1>` |
| `email_id` | `<Placeholder_Email_id1>` |
| `public_address` | `<Placeholder_Public_address1>` |
| `unclassified_value` (invalid mixed-case 40-hex value) | `<Placeholder_Unclassified_Value1>` |
| `transaction_hash` | `<Placeholder_Transaction_hash1>` |
| `number` | `<Placeholder_Number1>` |

The detector MUST validate/normalize ENS names, Ethereum addresses, transaction
hashes, emails, and phones. Only Stage 2 phonebook matches are `contact_name`.
Presidio PERSON matches and configured aliases are `person_name` and cannot be used
as recipients without user clarification. Generic numbers include integers, decimals, grouped values, signed
values, and monetary amounts.

Span precedence MUST be:

```text
ethereum_name -> email_id -> public_address -> unclassified_value -> transaction_hash
-> phone_number -> contact_name -> person_name -> number
```

Therefore digits inside a higher-priority span MUST NOT also become generic numbers.
For a complete 40-hex value, a missing prefix is supplied for validation and `0X`
is normalized to `0x`. All-lowercase and all-uppercase bodies are accepted as
unchecksummed addresses. Mixed-case bodies require a valid EIP-55 checksum.
Accepted addresses are stored as lowercase `0x` values. Invalid mixed-case values
retain their original text in the encrypted vault under `unclassified_value` and
MUST NOT be dereferenced into a transaction address.

### 6.2 Session-scoped indexing

The per-request mapping identity is `(user_id, session_id, prompt_id, source, category, normalized_value, wallet_address)`; identical identities within one request are deduplicated to one placeholder. The stored row is keyed only by `(user_id, session_id, placeholder)`; the vault never reuses a row across requests:

Requirements:

- every category starts at index 1 for a new session scope;
- category counters are independent;
- `contact_name` and `person_name` use separate durable counters;
- repeated normalized values within one request use one placeholder and one row;
- retries allocate a new placeholder because prompt IDs are not stored;
- a new prompt ID continues each category counter;
- different users, sessions, and categories have separate counters;
- newly introduced values under an existing session continue from the stored maximum.

Encoded segments containing protected entities MUST be sanitized and their visible
source region replaced with `<REDACTED_ENCODED>`, or the request MUST block if the
source cannot be rewritten safely.

### 6.3 Persistence

All accepted mappings MUST be resolved and inserted atomically in the Vault commit.
A storage, schema, constraint, or source-rewrite failure MUST block without returning
sanitized text. Rejected prompts MUST NOT write mappings or advance counters.

## 7. Stage 4 — local injection classification

Stage 4 MUST receive the Stage-3 masked visible view plus every masked decoded view.
Unmasked surrounding instructions MUST remain visible. Stage 4 MUST run locally
using the locally verified Horizon checkpoint.

The adapter MUST verify:

- immutable revision and SHA-256 model manifest;
- exact supported dependency versions;
- complete safetensors weight loading;
- a recognized two-class label mapping (including SAFE/INJECTION);
- the supported ModernBERT architecture and two-class classifier head;
- finite scores in `[0, 1]`.

Classification MUST cover the full input using overlapping token windows, default
512 tokens with 64 overlap and at most 64 aggregate windows. The final score MUST
be the maximum injection-class softmax probability across every window and decoded view.

| Source | ALLOW | SUSPICIOUS | BLOCK |
|---|---:|---:|---:|
| USER | `< 0.9963` | `>= 0.9963` and `< 0.9996` | `>= 0.9996` |
| EXTERNAL | `< 0.8932` | `>= 0.8932` and `< 0.965` | `>= 0.965` |

The classifier blocks when its source-specific blocking threshold is reached.
Other stages retain their BLOCK behavior.

BLOCK MUST prevent the Vault commit and all mapping writes. Timeout, crash,
incompatible runtime, incomplete coverage, or invalid output MUST also block at Stage 4.

## 8. Encrypted vault schema v10

Default path: `input_guardrails/data/vault_v2.db`.

The vault MUST use SQLCipher with a random 32-byte key stored only in an approved OS
credential backend. Plain SQLite/key fallback is forbidden. Missing key material for
an existing database MUST fail closed.

One mapping table and one counter table are used:

```text
placeholders
session_placeholder_counters
```

The vault mapping table contains exactly:

```text
user_id
session_id
wallet_address
source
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
path/keyring compatibility; `PRAGMA user_version` MUST equal 10 after opening (versions 5 to 9 migrate forward; version 4 and unknown layouts are rejected).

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
seed_word_count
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
| `INJECTION_BLOCK` | Stage-4 score crossed the blocking threshold |
| `MODEL_OUTPUT_INVALID` | Local model returned invalid output |
| `ENTITY_MATCH_LIMIT` | Entity bound exceeded |
| `PLACEHOLDER_STORAGE_FAILED` | Vault mapping transaction failed |
| `VAULT_SCHEMA_UNSUPPORTED` | Incompatible encrypted schema |
| `PIPELINE_BUSY` | Instance already has an active request |

Unknown failures MUST use a generic fail-closed explanation rather than exception
text.

## 12. Acceptance tests

A conforming implementation MUST verify:

- five-field API validation and identifier limits;
- exact four-stage ordering;
- secret blocks before the injection classifier;
- injection blocks before Presidio/database writes;
- SUSPICIOUS continues through the vault commit and requires review;
- all nine entity categories and overlap precedence;
- repeated-value deduplication within a request and independent per-category indexes;
- new names across prompts and user/session isolation;
- two SQLCipher tables, constraints, indexes, permissions, and ordinary-
  SQLite rejection;
- consistent concurrent allocation;
- safe block reasons and BLOCK output omission;
- real-model artifact/configuration validation and direct-inference parity;
- real-model end-to-end safe and injection paths;
- response/audit non-leakage.

Current implemented test result (1 December 2026): 50 passed, 0 failed, 0 skipped (`python -m unittest discover`). The 71-case v2 compatibility run below was reported by an earlier revision; its runner (`tools/run_smoke.py`) is not in the repository, so it is **not reproducible here** and is kept only as history:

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

## 13. Informative: resource limits and measured cost

These are not requirements. Defaults: 64 KiB input; 64 decode candidates; 512-token windows with 64 overlap and at most 64 windows per request (more than that blocks with `MODEL_WINDOW_LIMIT`); 512 entity matches; 120 s request deadline checked between stages; 90 s inference timeout; 180 s model load timeout. Measured on one CPU-only laptop: about 14 s cold start, about 1.5 GB resident, 0.12 s for a short request, 5 s for 8,000 characters and 43 s for 64 KiB of prose. See `docs/spec/firewall.md` section 10 for method and tables, and section 9 for known issues.
