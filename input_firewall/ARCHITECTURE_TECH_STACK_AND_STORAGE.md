# Input Guardrails: Architecture, Tech Stack, and Storage

**Current implementation:** v0.4.0 / vault schema v4

Entity detection prepares masked classifier views without vault writes. Injection
classification then blocks unsafe prompts before indexed placeholders are stored.
SUSPICIOUS prompts commit mappings for downstream review.

## Architecture

```text
Application
  |
  | prompt_id + session_id + prompt + source + user_id
  v
Stage 1: canonicalization and bounded decoding
  |
  v
Stage 2: secret detection --------------------------> BLOCK
  |
  v
Stage 4 prepare: Presidio/entity detection and temporary masking
  | no vault write
  v
Stage 3: local Horizon classification of masked views -> BLOCK
  |                         |
  | ALLOW or SUSPICIOUS     | SUSPICIOUS retains requires_review=True
  v
Stage 4 commit: indexed replacement
  |
  | atomically allocate and store session-scoped placeholders
  v
Sanitized GuardrailResponse + metadata-only audit event
```

SUSPICIOUS reaches the Stage-4 commit. BLOCK at Stage 2 prevents entity detection;
BLOCK at Stage 3 prevents vault writes and counter advances.

The public call is:

```python
pipeline.process(prompt_id, session_id, prompt, source, user_id)
```

`source` must be `USER` or `EXTERNAL`. The caller owns authentication and ID
generation. `prompt_id` remains request/audit metadata, `session_id` defines the
placeholder counter and conversation-history scope, and `user_id` isolates users.

### Component ownership

| Component | Responsibility |
|---|---|
| `main.py` / `bootstrap.py` | Construct model, detector, vault, audit logger, and pipeline |
| `core/pipeline.py` | Validate, enforce the one-instance gate, order stages, fail closed, build response/audit event |
| Stages 1-2 | Build canonical request views and maintain bounded session secret history |
| Horizon worker / Stage 3 | Own model lifecycle, token windows, score, and injection verdict |
| Presidio detector / Stage 4 | Detect and normalize spans, resolve overlap, replace entities, request atomic mappings |
| SQLCipher vault | Allocate session-scoped mappings and implement the standalone resolver store contract |
| Audit logger | Write metadata-only operational records |

### Ownership boundary with TypeScript core

The Python package owns the SQLCipher connection and encrypted placeholder vault.
This is a security boundary, not the application's general persistence layer: Stage
4 allocates/reuses mappings, commits them, and returns the corresponding sanitized
text as one operation. A TypeScript-side write after Python returns would break that
atomicity and could leave a prompt containing references that were never committed.

The TypeScript core owns its normal database modules (users, runs, chats, policy,
transactions, and retention metadata). Its future input-firewall wrapper should call
the Python public boundary and consume the structured response. It must not open the
SQLCipher file directly or mirror `placeholder_value` into the core database. Any
future lookup, resolution, deletion, or diagnostics operation should be exposed as a
narrow Python operation with the same authenticated `user_id`/`session_id` scope.

The hand-off rule is:

| Result | Wrapper action |
|---|---|
| `blocked=true` | Stop. Do not forward prompt text and never fall back to the original. |
| `verdict=SUSPICIOUS` | Keep `sanitized_prompt` behind the review gate. |
| `verdict=ALLOW` | Forward `sanitized_prompt` to the next core policy/LLM boundary. |

`sanitized_prompt` means entities have been replaced and Stage 3 did not block. It is
not wallet authorization and does not bypass the core policy, planning, or approval
gates.

One pipeline instance accepts one active request. A concurrent request to the same
object receives `PIPELINE_BUSY`; separate instances can process independently. When
instances share a vault, `BEGIN IMMEDIATE` serializes placeholder allocation.

## Tech stack

| Area | Technology |
|---|---|
| Language | Python 3.11-3.14 |
| Injection inference | PyTorch 2.15.0, Transformers 5.17.0 |
| Model | `Horizon-Labs/prompt-injection-guard-base` |
| Tokenizer/artifacts | tokenizers 0.23.3, safetensors 0.8.0 |
| Name detection | Presidio Analyzer and local spaCy `en_core_web_sm` |
| Web3 validation | `ens-normalize`, `eth-utils`, `eth-hash` |
| Contact validation | `phonenumbers`, `email-validator` |
| Secret validation | `mnemonic` BIP39 and deterministic patterns |
| Encrypted storage | SQLCipher through `sqlcipher3` |
| Key storage | Approved OS backend through Python `keyring` |
| Audit | Rotating metadata-only JSONL |
| Tests | `unittest`, real-model integration, reusable smoke runner |

## What is stored where

### Current-request RAM

Only for the active request:

- all five request fields, including the original prompt;
- canonical/scan text and decoded segments;
- detected secret/entity spans and normalized values;
- Horizon token windows, score, and verdict;
- sanitized text and mappings returned from the atomic vault operation.

Decoded text, spans, and entity originals are never written to audit logs or public
response metadata. Python reference cleanup is not physical RAM zeroization.

```text
prompt -> clean_text/scan_text/decoded_segments -> Horizon views
       -> entity spans -> normalized mapping identities -> sanitized_prompt

prompt_id + session_id + source + user_id
       -> history/vault isolation and response identifiers
```

### Pipeline-process RAM

- up to five normalized USER turns per `(user_id, session_id)` for split-secret
  detection;
- a random per-instance audit HMAC key;
- the open SQLCipher key reference while the vault is open;
- pipeline components and the one-request gate.

EXTERNAL prompts do not enter history. History is cleared per session or when the
pipeline closes.

### Model-worker memory

The separate spawned worker contains the verified Horizon model, tokenizer, temporary
token windows, tensors, logits, and scores. It receives temporarily masked visible and
decoded views at Stage 3, after entity detection. The model stays loaded until close,
timeout, crash, or termination.

### OS keyring

The OS credential service stores one random 32-byte SQLCipher key. The SHA-256 hash
of the absolute database path is only its account label, not the key. The key is not
stored in source, `.env`, reports, logs, or the database.

The account label is not an authorization mechanism and the key is not derived from
the path. OS credential-store permissions decide whether the running account may
retrieve it. Mapping rows use direct parameterized SQL lookups; schema v4 has no HMAC
lookup column.

### Encryption lifecycle

```text
First open
  -> lock initialization
  -> generate a random 32-byte key in the approved OS keyring
  -> create/open the SQLCipher file with that key
  -> create and validate schema v4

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

Three encrypted tables are used:

| Table | Purpose |
|---|---|
| `web3_placeholders` | `ethereum_name`, `public_address`, `transaction_hash` |
| `personal_placeholders` | `number`, `phone_number`, `contact_name`, `email_id` |
| `tool_resolutions` | successful `<ResolvedN>` mappings for trusted execution |

Each row stores:

```text
user_id
session_id
prompt_id
source
placeholder_name
placeholder_value (normalized original)
tag (entity category)
created_at
```

`tool_resolutions` stores the same user/session/source scope plus the source
placeholder, `<ResolvedN>`, resolved value, source tag, resolver name, and timestamp.

The complete isolation scope is:

```text
(user_id, session_id, source, tag)
```

For each tag, values receive `<...1>`, `<...2>`, and so on. A new prompt ID continues
the session counter. The vault does not store prompts, decoded segments, injection
scores, Stage-2 history, or audit events.

```text
ethereum_name     <Placeholder_Eth_name1>
contact_name      <Placeholder_Contact_name1>
phone_number      <Placeholder_Phone_number1>
email_id          <Placeholder_Email_id1>
public_address    <Placeholder_Public_address1>
transaction_hash  <Placeholder_Transaction_hash1>
number            <Placeholder_Number1>
```

Repeated normalized values reuse a placeholder inside
`(user_id, session_id, source, tag)`. Different prompt IDs in that session share the
same counter. Schema v4 has no TTL. Stage-4 commit writes atomically for both
ALLOW and SUSPICIOUS outcomes.

The vault structurally implements the separately packaged resolver's `ResolveStore`
interface. The application may pass `guardrail.vault` directly to `ResolveTool`; the
guardrails package does not import or contain resolver code.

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

`input_guardrails/data/models/horizon/` contains the downloaded tokenizer,
configuration, safetensors weights, and SHA-256 manifest. These large reproducible
artifacts are excluded from Git.

## Storage matrix

| Data | Request RAM | Process/worker RAM | SQLCipher | OS keyring | Audit JSONL | Response |
|---|---:|---:|---:|---:|---:|---:|
| Original prompt object | Yes | No long-term copy | No | No | No | No |
| Sanitized canonical prompt | Yes | No long-term copy | No | No | No | Yes when not blocked |
| Canonical/decoded views | Yes | Temporary inference copy | No | No | No | No |
| Raw entity value | Yes | Temporary mapping object | Normalized value | No | No | No |
| Placeholder and tag | Yes | Temporary mapping object | Yes | No | Count only | Yes when not blocked |
| Injection score | Yes | Temporary worker result | No | No | Yes | Yes |
| Stage-2 USER history | No after request | Up to five turns per user/session | No | No | No | No |
| SQLCipher key | No | Yes while vault is open | No | Yes | No | No |
| Raw IDs | Yes | Used for isolation | Yes | No | HMAC references only | Yes |

Rows do not expire automatically. The application must define retention and deletion.
Permanent vault removal also requires removal of its matching keyring credential.

## Output and persistence

```text
ALLOW       -> Stage-4 commit runs, mappings stored, sanitized text returned
SUSPICIOUS  -> Stage-4 commit runs, mappings stored, sanitized text returned,
               requires_review=True
BLOCK       -> no Stage-4 mapping write, no sanitized text/placeholders returned,
               safe reason_code + block_reason returned
```
