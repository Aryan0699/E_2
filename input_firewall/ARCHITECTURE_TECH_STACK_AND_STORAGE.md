# Input Guardrails: Architecture, Tech Stack, and Storage

**Historical architecture snapshot:** verified on 1 December 2026. The current model, thresholds, results and resource measurements are documented in [the technical guide](INPUT_FIREWALL_GUIDE.md) and [the final evaluation](eval/result_final/REPORT.md).

Companion documents: the code-level reference is [`docs/spec/firewall.md`](../docs/spec/firewall.md) (including the measured compute budget and the list of known issues); attachment handling is in [`docs/spec/attachments-and-document-extraction.md`](../docs/spec/attachments-and-document-extraction.md).

Entity detection prepares masked classifier views without vault writes. Injection
classification then blocks unsafe prompts before indexed placeholders are stored.
SUSPICIOUS prompts commit mappings for downstream review.

## Architecture

```text
Application
  |
  | prompt_id + session_id + prompt + source + user_id
  | (+ wallet_address, seed_review_approved, contact_names when called by the core worker)
  v
Stage 1: canonicalization and bounded decoding
  |
  v
Stage 2: secret detection, seed-word review gate (USER only), then user phonebook name matching
  |        --> BLOCK on secrets or on SEED_WORD_REVIEW_REQUIRED (core asks the user, then re-runs approved)
  |
  v
Stage 3 entity preparation: merge verified contacts with Presidio names; temporary masking
  | no vault write
  v
Stage 4 prompt injection: local configured classifier of masked views -> BLOCK
  |                         |
  | ALLOW or SUSPICIOUS     | SUSPICIOUS retains requires_review=True
  v
Vault commit: indexed replacement
  |
  | atomically allocate and store session-scoped placeholders
  v
Sanitized GuardrailResponse + metadata-only audit event
```

SUSPICIOUS reaches the vault commit. BLOCK at Stage 2 prevents entity detection;
BLOCK at Stage 4 prevents vault writes and counter advances.

The public call is:

```python
pipeline.process(prompt_id, session_id, prompt, source, user_id,
                 wallet_address=None, seed_review_approved=False, contact_names=())
```

`source` must be `USER` or `EXTERNAL` (typed chat text is `USER`; attachment text is `EXTERNAL`). `wallet_address` is the verified connected wallet (used to detect that wallet's private key and stored with USER mappings). `contact_names` are the signed-in user's phonebook names. The caller owns authentication and ID
generation. `prompt_id` remains request/audit metadata, `session_id` defines the
placeholder counter and conversation-history scope, and `user_id` isolates users.

### Component ownership

| Component | Responsibility |
|---|---|
| `main.py` / `bootstrap.py` | Construct model, detector, vault, audit logger, and pipeline |
| `core/pipeline.py` | Validate, enforce the one-instance gate, order stages, fail closed, build response/audit event |
| Stages 1-2 | Build canonical request views and maintain bounded session secret history |
| Prompt Guard worker / Stage 4 | Own model lifecycle, token windows, score, and injection verdict |
| Presidio detector / Stage 3 | Detect and normalize spans, resolve overlap, replace entities, request atomic mappings |
| Vault (`IpcVault` in the worker; core's `VaultRepository` owns the SQLCipher file; `SQLiteVault` is the standalone/test equivalent) | Allocate session-scoped mappings atomically |
| Audit logger | Write metadata-only operational records |

### Ownership boundary with TypeScript core

In the integrated deployment the **TypeScript core owns the SQLCipher vault**. The
Python worker never opens the database: after Stage 4 accepts a prompt it sends one
`vault.resolve` request over the worker's stdio channel, core allocates and stores
all placeholders in a single `BEGIN IMMEDIATE` transaction and commits before it
replies, and only then does Python build `sanitized_prompt` from names that are
already durable. A write after the response would break that atomicity and could
leave a prompt containing references that were never committed, which is why the
commit happens before the response is built. `SQLiteVault` (the Python-owned
SQLCipher implementation of the same v10 schema) is used only by the standalone
`create_guardrail()` path, `check_vault` and tests.

The TypeScript core also owns its ordinary database modules (users, runs, chats,
policy, transactions, retention metadata). It must not mirror `placeholder_value`
into those tables. Lookup, resolution and deletion are core-side operations over
the same vault, scoped by authenticated `user_id`/`session_id`.

The hand-off rule is:

| Result | Wrapper action |
|---|---|
| `blocked=true` | Stop. Do not forward prompt text and never fall back to the original. |
| `verdict=SUSPICIOUS` | Intended: keep `sanitized_prompt` behind a review gate. Actual core behaviour: warn the user and continue (see `docs/spec/firewall.md` K-21). |
| `verdict=ALLOW` | Forward `sanitized_prompt` to the next core policy/LLM boundary. |

`sanitized_prompt` means entities have been replaced and Stage 4 did not block. It is
not wallet authorization and does not bypass the core policy, planning, or approval
gates.

One pipeline instance accepts one active request. A concurrent request to the same
object receives `PIPELINE_BUSY`; separate instances can process independently. When
instances share a vault, `BEGIN IMMEDIATE` serializes placeholder allocation.

## Tech stack

| Area | Technology |
|---|---|
| Language | Python 3.11-3.14 |
| Injection inference | PyTorch 2.15.0 (`+cpu` build, CPU only), Transformers 5.17.0 |
| Model | `meta-llama/Llama-Prompt-Guard-2-86M` |
| Tokenizer/artifacts | tokenizers 0.23.3, safetensors 0.8.0 |
| Name detection | Presidio Analyzer and local spaCy `en_core_web_sm` |
| Web3 validation | `ens-normalize`, `eth-utils`, `eth-keys` (private-key to address check), `eth-hash` |
| Contact validation | `phonenumbers`, `email-validator` |
| Secret validation | `mnemonic` BIP39 and deterministic patterns |
| Encrypted storage | SQLCipher through `sqlcipher3` |
| Key storage | Approved OS backend through Python `keyring` |
| Audit | Rotating metadata-only JSONL |
| Tests | `unittest` (50 tests incl. real-model integration; `pytest` is not installed); the earlier smoke runner (`tools/run_smoke.py`) is not in the repository |

## What is stored where

### Current-request RAM

Only for the active request:

- all five request fields, including the original prompt;
- canonical/scan text and decoded segments;
- detected secret/entity spans and normalized values;
- Injection classifier token windows, score, and verdict;
- sanitized text and mappings returned from the atomic vault operation.

Decoded text, spans, and entity originals are never written to audit logs or public
response metadata. Python reference cleanup is not physical RAM zeroization.

```text
prompt -> clean_text/scan_text/decoded_segments -> injection classifier views
       -> entity spans -> normalized mapping identities -> sanitized_prompt

prompt_id + session_id + source + user_id
       -> history/vault isolation and response identifiers
```

### Pipeline-process RAM

- up to five normalized USER turns per `(user_id, session_id)` for split-secret
  detection, bounded globally by 1,024 scopes and 1 MiB in total (see K-14);
- a random per-instance audit HMAC key;
- the open SQLCipher key reference while the vault is open;
- pipeline components and the one-request gate.

EXTERNAL prompts do not enter history. History is cleared per session or when the
pipeline closes.

### Model-worker memory

The separate spawned worker contains the configured injection model, tokenizer, temporary
token windows, tensors, logits, and scores. It receives temporarily masked visible and
decoded views at Stage 4, after entity detection. The model stays loaded until close,
timeout, crash, or termination.

### OS keyring

The OS credential service stores one random 32-byte SQLCipher key. The SHA-256 hash
of the absolute database path is only its account label, not the key. The key is not
stored in source, `.env`, reports, logs, or the database.

The account label is not an authorization mechanism and the key is not derived from
the path. OS credential-store permissions decide whether the running account may
retrieve it. Mapping rows use direct parameterized SQL lookups; schema v10 has no HMAC
lookup column.

### Encryption lifecycle

```text
First open
  -> lock initialization
  -> generate a random 32-byte key in the approved OS keyring
  -> create/open the SQLCipher file with that key
  -> create or migrate and validate schema v10

Later open
  -> retrieve the same key under OS keyring access controls
  -> SQLCipher decrypts pages as the process reads them

Write
  -> BEGIN IMMEDIATE
  -> direct scoped lookup and placeholder allocation
  -> SQLCipher encrypts committed pages

Close
  -> close SQLCipher connection
  -> clear the vault object's key-byte reference
```

An existing non-empty database without its matching keyring entry is rejected. The
file path, path hash, or database file alone is insufficient to open the vault.

### SQLCipher vault

Default path:

```text
input_guardrails/data/vault_v2.db
```

Two encrypted tables are used:

| Table | Purpose |
|---|---|
| `placeholders` | all nine input-firewall categories |
| `session_placeholder_counters` | next category index per user and session |

Each row stores:

```text
user_id
session_id
wallet_address
source
placeholder
value (normalized original)
```

Phonebook lookups allocate `<Placeholder_Public_addressN>` using the shared counter
and save the recipient address in `placeholders`.

The complete isolation scope is:

```text
(user_id, session_id)
```

For each tag, values receive `<...1>`, `<...2>`, and so on. A new prompt ID continues
the session counter. The vault does not store prompts, decoded segments, injection
scores, Stage-2 history, or audit events.

```text
ethereum_name     <Placeholder_Eth_name1>
contact_name      <Placeholder_ContactName1>  (Stage 2 phonebook match)
person_name       <Placeholder_PersonName1>   (Stage 3 Gravitee/alias)
phone_number      <Placeholder_Phone_number1>
email_id          <Placeholder_Email_id1>
public_address    <Placeholder_Public_address1>
unclassified_value <Placeholder_Unclassified_Value1>
transaction_hash  <Placeholder_Transaction_hash1>
number            <Placeholder_Number1>
```

`contact_name`, `person_name`, and `unclassified_value` have different rows in
`session_placeholder_counters`. Only `contact_name` may be passed to the phonebook
resolve tool. A `person_name` reference in a transaction argument is stopped at
the reference gate until the user supplies an ENS name or wallet address. Existing
`<Placeholder_NameN>` and `<Placeholder_Contact_nameN>` rows remain readable as
legacy contact references; their original detection source cannot be recovered.

Repeated normalized values share a placeholder within a request. Different prompt
IDs in that session share the category counter but receive new names. The two name
categories have independent counters. Schema v10 has no TTL.
The vault commit writes atomically for both
ALLOW and SUSPICIOUS outcomes.

Phonebook resolution is implemented in the TypeScript core over the same vault (`reference-gate`, resolve tool). `SQLiteVault` exposes `resolve()`, `diagnostics()` and `close()` only; a separately packaged `ResolveStore` interface is **not** implemented by this repository's code (an earlier version of this document claimed it was).

### Audit files

Default path:

```text
input_guardrails/logs/guardrails.jsonl
```

Stored metadata includes trace ID, pseudonymous user/session/prompt references,
source, stage, verdict, reason, injection score, flags, entity counts, duration, and
model revision. Raw identifiers, prompt text, decoded text, original entities,
secrets, keys, and exception tracebacks are excluded.

### Local model files

`input_guardrails/data/models/llama-prompt-guard-2-86m/` contains the downloaded tokenizer,
configuration, safetensors weights, and SHA-256 manifest. These large reproducible
artifacts are excluded from Git.

## Compute summary

Measured on one machine (i5-13420H, CPU only, 1 December 2026; full method and
tables in `docs/spec/firewall.md` section 10): worker cold start about 14 s
(spaCy/Presidio 5.6 s, model load 7.1 s); resident memory about 1.5 GB
(worker 0.8 GB + model process 1.1 GB); per request about 0.12 s for a short
transaction request, 0.5 s for 1 KiB, 5 s for 8,000 characters, 22 s for 32 KB and
43 s for 64 KiB of English prose (Stage 4 is about 0.6 s per KiB). One worker, one
request at a time. The core runs a second worker inside the MCP process.

## Storage matrix

| Data | Request RAM | Process/worker RAM | SQLCipher | OS keyring | Audit JSONL | Response |
|---|---:|---:|---:|---:|---:|---:|
| Original prompt object | Yes | No long-term copy | No | No | No | No |
| Sanitized canonical prompt | Yes | No long-term copy | No | No | No | Yes when not blocked |
| Canonical/decoded views | Yes | Temporary inference copy | No | No | No | No |
| Raw entity value | Yes | Temporary mapping object | Normalized value | No | No | No |
| Placeholder and tag | Yes | Temporary mapping object | Yes | No | Count only | Yes when not blocked |
| Injection score | Yes | Temporary worker result | No | No | Yes | Yes |
| Stage-2 USER history | No after request | Up to five turns per user/session (global caps) | No | No | No | No |
| SQLCipher key | No | Yes while vault is open | No | Yes | No | No |
| Raw IDs | Yes | Used for isolation | Yes | No | HMAC references only | Yes |

Rows do not expire automatically. The application must define retention and deletion.
Permanent vault removal also requires removal of its matching keyring credential.

## Output and persistence

```text
ALLOW       -> vault commit runs, mappings stored, sanitized text returned
SUSPICIOUS  -> vault commit runs, mappings stored, sanitized text returned,
               requires_review=True
BLOCK       -> no vault mapping write, no sanitized text/placeholders returned,
               safe reason_code + block_reason returned
```
