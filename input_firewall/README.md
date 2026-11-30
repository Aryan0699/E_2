# Input Guardrails

A local input-security pipeline with four checks and a deferred vault commit:

1. Unicode canonicalization and bounded decoding;
2. deterministic secret detection;
3. Presidio/entity detection and temporary masking without storage;
4. local Llama Prompt Guard 2 classification of the masked visible and decoded views.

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
# Optional when run through core: core downloads the model on first start.
.venv/bin/python -m input_guardrails.scripts.download_models
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

Run these commands from `input_firewall/`. Install CPU-only PyTorch first: it is
required by Prompt Guard 2 but is intentionally absent from `requirements.txt`, because a
generic PyTorch requirement can download CUDA-related packages. Installing only
`requirements.txt` or running only `pip install -e .` does not install PyTorch and
is not a complete firewall setup. The project uses `requirements.txt` through
`pyproject.toml` for its remaining dependencies, including the pinned spaCy
`en_core_web_sm` wheel.

The Llama Prompt Guard 2 86M checkpoint is not a Python package. Accept access to
the gated [Meta model](https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M)
and run `hf auth login` or provide `HF_TOKEN` before downloading. It is installed
to `input_guardrails/data/models/llama-prompt-guard-2-86m/` with a SHA-256
manifest. When started through `core`, a missing checkpoint is downloaded
automatically. Set `FIREWALL_MODEL_REVISION` to pin a known commit if needed.

The vault requires an approved, unlocked OS credential backend: Linux Secret Service,
macOS Keychain, or Windows Credential Vault. There is no plaintext key fallback.

### Windows setup notes

The commands above use POSIX paths. On Windows (PowerShell), use the venv's
`Scripts` folder instead of `bin`:

```powershell
py -3 -m venv .venv
.venv\Scripts\python.exe -m pip install "torch==2.15.0" --index-url https://download.pytorch.org/whl/cpu
.venv\Scripts\python.exe -m pip install -e .
.venv\Scripts\python.exe -m input_guardrails.scripts.download_models
.venv\Scripts\python.exe -m input_guardrails.scripts.check_vault
.venv\Scripts\python.exe -m input_guardrails.scripts.check_runtime
```

Things to take care of:

- **Point core at the Windows interpreter.** In `core/.env` set
  `FIREWALL_PYTHON_BIN=../input_firewall/.venv/Scripts/python.exe`. The default
  `.venv/bin/python` does not exist on Windows and core fails with `PYTHON_NOT_FOUND`.
- **Vault file-mode check is skipped.** `check_vault` requires `0o600`/`0o700` on
  Linux/macOS. Windows has no POSIX mode bits (Python always reports `0o666`/`0o777`
  and `chmod` cannot tighten them), so the check reports `"mode_check": "SKIPPED_ON_WINDOWS"`.
  Protection there comes from the user-profile ACL plus SQLCipher encryption with the
  key held in Windows Credential Manager. Keep the project under your own user profile,
  and do not place it in a folder shared with other accounts.
- **Native libraries load before stdio IPC starts.** On Windows, loading native extension
  DLLs (numpy/spaCy) can deadlock while another thread is blocked reading the stdin pipe.
  `input_guardrails.worker` therefore imports them before starting its IPC reader thread.
  Keep that ordering if you change the worker's startup.
- **Child processes must not inherit the stdin pipe.** The same blocked read also freezes
  the model subprocess (multiprocessing) at startup, which shows up as an endless
  `injection model loading` and `/health/ready` stuck on `starting`. On Windows the worker
  reads IPC from a private, non-inheritable duplicate of stdin and points the real stdin
  at `NUL` before spawning anything.
- **Expect slow cold starts.** The first start after install or reboot can take 30 s or
  more while Defender scans the venv. Keeping the project outside OneDrive-synced
  folders (e.g. `C:\dev\`) speeds this up noticeably.
- **Encoding of `.env` files.** Save them as UTF-8 *without* BOM. Windows PowerShell
  5.1's `Set-Content -Encoding utf8` writes a BOM, which corrupts the first variable.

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
            wallet_address="0x1111111111111111111111111111111111111111",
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
  -> Python process(prompt_id, session_id, prompt, source, user_id, wallet_address)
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
        "prompt": "Send <Placeholder_Number1> ETH to <PlaceholderContactName1>",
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
A complete 64-hex candidate is first converted to an address locally with `eth_keys`.
If it matches the authenticated connected wallet, Stage 2 blocks even when the text
calls it a transaction hash. Nonmatches follow the existing nearby private-key and
transaction-hash word rule. Neither the candidate nor derived address is logged.
A detected secret blocks immediately. USER history is scoped by `(user_id,
session_id)` and retained only in bounded process RAM; EXTERNAL text never enters it.
After scanning the original text for secrets, Stage 2 also finds whole contact names
from the signed-in user's phonebook. It passes those matches to Stage 3 in memory.

### Stage 3 — entity preparation

Entity detection merges Stage 2 phonebook matches with its own matches and prepares
category markers for the classifier without writing to the vault. A saved phonebook
name becomes `<PlaceholderContactNameN>` (`contact_name`); a person name detected only
by Presidio becomes `<PlaceholderNameN>` (`person_name`). Each category has its own
session counter. Repeated values within a prompt share one placeholder.

```mermaid
flowchart TD
  A[Authenticated user input] --> B[Stage 1: canonicalize]
  B --> C[Stage 2: scan original text for secrets]
  C -->|secret or seed review required| X[Stop before vault write]
  C -->|safe| D[Match names in user's phonebook]
  D --> E[Stage 3: merge phonebook matches and Presidio entities]
  E --> F[Temporary category masks for Stage 4 classifier]
  F -->|BLOCK| X
  F -->|ALLOW or SUSPICIOUS| G[Atomic vault commit]
  G --> H[contact_name: PlaceholderContactName counter]
  G --> I[person_name: PlaceholderName counter]
  H --> J[Sanitized prompt to agent]
  I --> J
  J --> K{Recipient reference?}
  K -->|contact_name| L[Resolve using phonebook]
  K -->|person_name| M[Ask user for ENS name or wallet address]
```

Older `<Placeholder_NameN>` and `<Placeholder_Contact_nameN>` values remain readable
as legacy contact references. They cannot be reliably reclassified retroactively.

### Stage 4 — prompt injection classification

The verified local Llama Prompt Guard 2 model classifies temporarily masked visible
and decoded views after entity detection. It uses overlapping token windows and
the maximum MALICIOUS probability.

| Source | SUSPICIOUS | BLOCK |
|---|---:|---:|
| USER | `>= 0.50` | `>= 0.70` |
| EXTERNAL | `>= 0.30` | `>= 0.50` |

The `INPUT_GUARDRAILS_INJECTION_THRESHOLD` environment override sets both warning
and block thresholds for both sources; leave it unset to use the table above.
Other firewall stages can still block invalid input or secrets. BLOCK stops before any mapping
write. SUSPICIOUS deliberately
continues to the vault commit, returns sanitized text, persists mappings, and sets
`requires_review=True` for later application logic.

### Vault commit — entity replacement

Entity detection runs in Stage 3, before Stage 4, and substitutes category markers such as
`<TRANSACTION_HASH>` in classifier-only views. It does not allocate placeholder
numbers or write to the vault. Accepted prompts then commit the actual indexed
placeholders atomically. The audit and worker logs record the score, reason code,
detected tag counts, and number of committed mappings without raw values.

Recognizes nine categories:

- Ethereum names;
- contact names;
- detected person names (unverified);
- phone numbers;
- email IDs;
- public Ethereum addresses;
- unclassified 40-hex values with an invalid mixed-case checksum;
- transaction hashes;
- generic numbers, including monetary amounts.

Specific entities take priority over generic numbers, so digits inside a phone,
address, hash, email, ENS name, or contact span are not replaced twice.

Each category starts at index 1 for each session scope. Repeated normalized values
within one prompt share a placeholder; later prompts receive new names:

```text
Send 5 ETH to alice.eth and 10 USDC to bob.eth
->
Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Eth_name2>
```

Another `prompt_id` continues the session counter. A new `(user_id, session_id)`
scope starts each category at 1. Retries allocate new names because prompt IDs are
not stored in the six-column mapping table.

## Encrypted vault v10

Default database: `input_guardrails/data/vault_v2.db`.

The SQLCipher database has two tables:

- `placeholders`: every input-firewall category;
- `session_placeholder_counters`: next number per user, session, and category;

The `placeholders` table has exactly `user_id`, `session_id`, `wallet_address`,
`source`, `placeholder`, and `value`. Authenticated USER rows store the lowercase wallet
address; EXTERNAL rows use NULL. Pre-v6 USER rows migrate with an empty wallet
address because the old schema did not record it. Names are unique per user and
session, and allocation and insertion are atomic across concurrent connections.
Phonebook resolution also saves `<Placeholder_Public_addressN>` in `placeholders`
using the same session counter. Version 6 vaults migrate old `<ResolvedN>` rows
into `placeholders` before `tool_resolutions` is removed.
Version 8 vaults migrate their counter table to add `person_name`; existing
contact mappings and counter values are preserved.
Version 9 vaults migrate their counter table to add `unclassified_value`.

Stage 3 accepts a complete 40-hex value with no prefix, `0x`, or `0X`.
Lowercase and uppercase bodies are valid unchecksummed addresses; mixed-case
bodies must pass EIP-55. Valid addresses become lowercase `0x` values stored
under `<Placeholder_Public_addressN>`. Invalid mixed-case values keep their
original text in the encrypted vault under `<Placeholder_Unclassified_ValueN>`.
The reference gate refuses unclassified values as transaction addresses.

Unambiguous v5 vaults migrate atomically. A v5 vault with the same placeholder name
assigned to different USER and EXTERNAL values cannot fit this schema and fails
closed without losing its old tables.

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

## Verified model runtime

- PyTorch 2.15.0;
- Transformers 5.17.0;
- tokenizers 0.23.3;
- Hugging Face Hub 1.33.0;
- safetensors 0.8.0.

Model artifacts are pinned by SHA-256 manifest. Runtime loading verifies weights,
the two-class label mapping, and the DeBERTa v2 configuration before the worker
reports ready.

## Tests

Run all implemented tests:

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

Current implemented result: **18 passed**. This includes two end-to-end tests with the
real Prompt Guard 2 model, real Presidio detector, and real SQLCipher.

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
