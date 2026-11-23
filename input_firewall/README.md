# Input Guardrails

A local input-security pipeline with four checks and a deferred vault commit:

1. Unicode canonicalization and bounded decoding;
2. deterministic secret detection;
3. Presidio/entity detection and temporary masking without storage;
4. local prompt-injection classification of the masked visible and decoded views
   (the Horizon Hugging Face model by default, or a local Ollama model).

Only ALLOW and SUSPICIOUS results commit indexed placeholders to the encrypted vault.

The four-stage component returns a structured decision and sanitized text. It does
not call a main LLM, authorize wallet operations, or sign transactions. A separately
installed resolve tool may consume the pipeline's vault through its store interface.

Documentation:

- [`IMPLEMENTATION_AND_TESTING_GUIDE.md`](IMPLEMENTATION_AND_TESTING_GUIDE.md) — full
  implementation flow and test reproduction;
- [`INPUT_PIPELINE_SPEC.md`](INPUT_PIPELINE_SPEC.md) — normative requirements;
- [`ARCHITECTURE_TECH_STACK_AND_STORAGE.md`](ARCHITECTURE_TECH_STACK_AND_STORAGE.md) —
  short architecture, technology, and storage reference.

## Installation

```bash
python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -e .
# Optional when run through core: core downloads the pinned model on first start.
.venv/bin/python -m input_guardrails.scripts.download_models --revision fc071c5754f8cf2edce9dc1d7fd3513ef9287007
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

Run these commands from `input_firewall/`. Installing the project in editable mode
uses `requirements.txt` through `pyproject.toml`, so there is one dependency source
instead of a separate package-install step. That includes the spaCy
`en_core_web_sm` model, which is pinned as a wheel URL in `requirements.txt`.

### Injection classifier backend

Stage 3 scoring is selected by environment variables (core forwards every
`INPUT_GUARDRAILS_*` variable to the worker):

| Variable | Default | Meaning |
|---|---|---|
| `INPUT_GUARDRAILS_CLASSIFIER_BACKEND` | `horizon` | `horizon` or `ollama` |
| `INPUT_GUARDRAILS_OLLAMA_URL` | `http://localhost:11434` | Ollama API base URL |
| `INPUT_GUARDRAILS_OLLAMA_MODEL` | `gemma2:9b` | Ollama model used as the judge |

`horizon` (the default) uses the Hugging Face checkpoint below. With `ollama` no Hugging Face packages or
checkpoint are needed: keep
`ollama serve` running and `ollama pull gemma2:9b` once. The worker checks at startup
that the server answers and the model is installed (`LOCAL_MODEL_UNAVAILABLE`
otherwise), and core skips the model download. The torch/transformers pins in
`requirements.txt` are only used by the `horizon` backend.

The Horizon checkpoint (~1.2 GB, `horizon` backend only) is not a Python package. It is installed to
`input_guardrails/data/models/horizon/` with a SHA-256 manifest. When the pipeline
is started through `core`, a missing checkpoint is downloaded automatically at the
revision pinned by `FIREWALL_MODEL_REVISION` (see `core/.env.example`).

The vault requires an approved, unlocked OS credential backend: Linux Secret Service,
macOS Keychain, or Windows Credential Vault. There is no plaintext key fallback.

## Public API

The caller supplies five fields:

```python
from input_guardrails import create_guardrail


def main():
    with create_guardrail() as guardrail:
        guardrail.classifier.load()  # Optional startup warm-up.
        result = guardrail.process(
            prompt_id="prompt-123",
            session_id="session-456",
            prompt="Send 0.5 ETH to alice.eth",
            source="USER",
            user_id="user-789",
        )
        print(result.to_dict())
        guardrail.clear_user_context("user-789", "session-456")


if __name__ == "__main__":
    main()
```

`source` is exactly `USER` or `EXTERNAL` and must be assigned by the application.
The prompt cannot change its own source.

For a future core wrapper, `result.sanitized_prompt` is the only prompt text that may
be considered for the main LLM. Forward it only when `blocked` is false. An ALLOW
result is ready for the next application policy check; a SUSPICIOUS result still has
sanitized text but must remain held for review while `requires_review` is true. Never
fall back to the original prompt when sanitized output is absent.

## Core integration and database ownership

The TypeScript core owns the encrypted placeholder vault. The Python worker prepares
masked classifier views without storage, then requests an atomic `vault.resolve`
through the worker bridge only after ALLOW or SUSPICIOUS. The core commits mappings
before returning placeholder names to Python, which then constructs `sanitized_prompt`.
The ordinary application database for users, chats, policies, and transactions is
separate from the vault. Do not copy normalized entity values into it.

The intended wrapper flow is:

```text
user input
  -> Python process(prompt_id, session_id, prompt, source, user_id)
  -> BLOCK: stop; use safe reason metadata only
  -> SUSPICIOUS: hold sanitized_prompt for review
  -> ALLOW: pass sanitized_prompt to the next core policy/LLM boundary
```

## Standalone resolver connection

Install the standalone `session-resolve-tool` package beside Input Guardrails. The
encrypted vault already implements its store interface, so the host can pass the same
vault object directly without copying sensitive mappings into another database:

```python
from resolve_tool import ResolveContext, ResolveTool

resolver = ResolveTool(guardrail.vault, providers=trusted_providers)
resolved = resolver.call(
    {
        "prompt": "Send <Placeholder_Number1> ETH to <Placeholder_Contact_name1>",
        "other_info": None,
    },
    context=ResolveContext.validate(user_id, session_id, "USER"),
)
```

The resolver package owns resolution behavior. Input Guardrails only produces
session-scoped mappings and provides encrypted store operations.

## Processing behavior

### Stage 1 — canonicalization

Enforces the 64 KiB input bound, applies NFKC, removes configured invisible Unicode,
sets spoofing flags, and creates bounded scan-only decoded candidates for Base64,
hexadecimal text, URL encoding, HTML entities, and hidden Unicode.

### Stage 2 — secret detection

Scans canonical and decoded views for valid BIP39 phrases, contextual recovery text,
API/JWT/password credentials, keystore JSON, and private or ambiguous 64-hex values.
A detected secret blocks immediately. USER history is scoped by `(user_id,
session_id)` and retained only in bounded process RAM; EXTERNAL text never enters it.

### Stage 3 — injection classification

The configured local classifier scores temporarily masked visible and decoded views
after entity detection and uses the maximum injection probability over all views.

- `ollama`: the text is sent to the local Ollama model as untrusted data inside a
  random per-request boundary, with temperature 0 and a JSON schema answer
  `{"injection_probability": 0..1}`. Long views are split into overlapping
  3000-character windows (`max_model_windows` still applies). Malformed or
  out-of-range answers, HTTP errors, connection errors, a full context window and
  timeouts (`inference_timeout_seconds`, shared across all windows of a request) all
  raise a reason code, so Stage 3 fails closed (BLOCK). Prompt text is never logged.
- `horizon`: the verified local Horizon model with overlapping token windows and the
  maximum INJECTION probability.

| Source | SUSPICIOUS | BLOCK |
|---|---:|---:|
| USER | `>= 0.50` | `>= 0.75` |
| EXTERNAL | `>= 0.30` | `>= 0.50` |

BLOCK stops before any mapping write. SUSPICIOUS deliberately
continues to the vault commit, returns sanitized text, persists mappings, and sets
`requires_review=True` for later application logic.

### Stage 4 — entity replacement

Entity detection runs before Stage 3 and substitutes category markers such as
`<TRANSACTION_HASH>` in classifier-only views. It does not allocate placeholder
numbers or write to the vault. Accepted prompts then commit the actual indexed
placeholders atomically. The audit and worker logs record the score, reason code,
detected tag counts, and number of committed mappings without raw values.

Recognizes seven categories:

- Ethereum names;
- contact names;
- phone numbers;
- email IDs;
- public Ethereum addresses;
- transaction hashes;
- generic numbers, including monetary amounts.

Specific entities take priority over generic numbers, so digits inside a phone,
address, hash, email, ENS name, or contact span are not replaced twice.

Each category starts at index 1 for each session scope. Repeated normalized values in
later prompts in the same session reuse their placeholder:

```text
Send 5 ETH to alice.eth and 10 USDC to bob.eth
->
Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Eth_name2>
```

Another `prompt_id` continues the session counter. A new `(user_id, session_id,
source)` scope starts each category at 1.

## Encrypted vault v4

Default database: `input_guardrails/data/vault_v2.db`.

The SQLCipher database has two Stage-4 mapping tables and one tool-resolution table:

- `web3_placeholders`: `ethereum_name`, `public_address`, `transaction_hash`;
- `personal_placeholders`: `number`, `phone_number`, `contact_name`, `email_id`.
- `tool_resolutions`: encrypted source-placeholder to `<ResolvedN>` mappings.

Each row stores `user_id`, `session_id`, origin `prompt_id`, `source`, `placeholder_name`,
normalized `placeholder_value`, category `tag`, and creation time. Unique indexes
enforce one name and one normalized value per session scope. Allocation and insertion
are atomic across concurrent connections. The vault implements the standalone
resolver's store methods (`lookup_placeholders`, `persist_resolutions`, and
`lookup_resolved`) without importing the resolver package.

Prompt-scoped schemas are intentionally not migrated automatically because two
different prompts may already assign the same placeholder name to different values.
Start with a fresh v4 vault after preserving any required legacy data separately.

## Response behavior

- ALLOW: sanitized text and committed placeholder metadata;
- SUSPICIOUS: the same, plus `requires_review=True`;
- BLOCK: no sanitized text or placeholder metadata.

Every block includes a stable `reason_code`, safe `block_reason`, and
`blocking_stage`. Raw exception messages, secret values, entity originals, and keys
are not returned.

## Audit

`input_guardrails/logs/guardrails.jsonl` contains metadata only: pseudonymous hashes
of user/session/prompt IDs, source, stage, verdict, reason, score, flags, category
counts, duration, and model revision. It never stores prompt text, decoded text,
entity values, spans, credentials, or encryption keys.

## Verified model runtime (horizon backend)

- PyTorch 2.15.0;
- Transformers 5.17.0;
- tokenizers 0.23.3;
- Hugging Face Hub 1.33.0;
- safetensors 0.8.0.

Model artifacts are pinned by SHA-256 manifest. Runtime loading verifies weights,
labels, ModernBERT layout, attention windows, normalization, and initialized rotary
frequency buffers before the worker reports ready.

## Tests

Run all implemented tests:

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

This includes end-to-end tests with the configured classifier (real Ollama model or
real Horizon model), real Presidio detector, and real SQLCipher. The Ollama adapter's
unit tests (`tests/unit/test_ollama_classifier.py`) use a local fake HTTP server; the
Horizon runtime checks are skipped unless `INPUT_GUARDRAILS_CLASSIFIER_BACKEND=horizon`.

Run the supplied 71-case suite:

```bash
.venv/bin/python tools/run_smoke.py \
  --dataset /absolute/path/to/smoke_cases.jsonl \
  --output smoke_reports/pipeline_v2
```

Latest v2 result: **33 PASS, 1 FAIL, 37 REVIEW, 0 SKIP, 0 ERROR**. The remaining FAIL
is the previously known narrative-prefixed cross-turn BIP39 assembly gap. Several
REVIEW rows are legacy TTL, cross-prompt reuse, identity/card, or preserve-amount
oracles that intentionally do not match the new v2 contract.

An ALLOW result is not authorization for a wallet, transaction, tool, or other
downstream action.
