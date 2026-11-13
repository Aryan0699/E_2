# Input Guardrails: Architecture, Tech Stack, and Storage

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
Stage 3: local Horizon injection classification ----> BLOCK
  |                         |
  | ALLOW or SUSPICIOUS     | SUSPICIOUS retains requires_review=True
  v
Stage 4: Presidio/entity detection and replacement
  |
  | atomically allocate and store prompt-scoped placeholders
  v
Sanitized GuardrailResponse + metadata-only audit event
```

SUSPICIOUS continues through Stage 4. BLOCK at Stage 2 or 3 prevents entity detection
and database writes.

## Tech stack

| Area | Technology |
|---|---|
| Language | Python 3.11+ |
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

- original prompt and five request fields;
- canonical/scan text and decoded segments;
- detected secret/entity spans and normalized values;
- Horizon token windows, score, and verdict;
- sanitized text and mappings returned from the atomic vault operation.

Decoded text, spans, and entity originals are never written to audit logs or public
response metadata. Python reference cleanup is not physical RAM zeroization.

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
token windows, tensors, logits, and scores. It receives canonical visible and decoded
views at Stage 3, before entity replacement. The model stays loaded until close,
timeout, crash, or termination.

### OS keyring

The OS credential service stores one random 32-byte SQLCipher key. The SHA-256 hash
of the absolute database path is only its account label, not the key. The key is not
stored in source, `.env`, reports, logs, or the database.

### SQLCipher vault

Default path:

```text
input_guardrails/data/vault_v2.db
```

Two encrypted tables are used:

| Table | Allowed category tags |
|---|---|
| `web3_placeholders` | `ethereum_name`, `public_address`, `transaction_hash` |
| `personal_placeholders` | `number`, `phone_number`, `contact_name`, `email_id` |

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

The complete isolation scope is:

```text
(user_id, session_id, prompt_id, source, tag)
```

For each tag, values receive `<...1>`, `<...2>`, and so on. A new prompt ID restarts
every category at 1. The vault does not store prompts, decoded segments, injection
scores, Stage-2 history, or audit events.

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

## Output and persistence

```text
ALLOW       -> Stage 4 runs, mappings stored, sanitized text returned
SUSPICIOUS  -> Stage 4 runs, mappings stored, sanitized text returned,
               requires_review=True
BLOCK       -> no Stage-4 mapping write, no sanitized text/placeholders returned,
               safe reason_code + block_reason returned
```
