# Input Guardrails

A local input-security pipeline with four checks and a deferred vault commit:

1. Unicode canonicalization and bounded decoding;
2. deterministic secret detection;
3. Gravitee BERT/entity detection and temporary masking without storage;
4. local Horizon classification of the masked visible and decoded views.

Only ALLOW and SUSPICIOUS results commit indexed placeholders to the encrypted vault.

The four-stage component returns a structured decision and sanitized text. It does
not call a main LLM, authorize wallet operations, or sign transactions. A separately
installed resolve tool may consume the pipeline's vault through its store interface.

Documentation:

- [`../docs/spec/firewall.md`](../docs/spec/firewall.md) — code-level reference, known issues, test inventory and the measured compute budget;
- [`../docs/spec/attachments-and-document-extraction.md`](../docs/spec/attachments-and-document-extraction.md) — how attachment and web text reaches the firewall as `EXTERNAL`;
- [`INPUT_FIREWALL_GUIDE.md`](INPUT_FIREWALL_GUIDE.md) — current stages, checks, limits and code map;
- [`eval/RUNBOOK.md`](eval/RUNBOOK.md) — evaluation reproduction;
- [`INPUT_PIPELINE_SPEC.md`](INPUT_PIPELINE_SPEC.md) — normative requirements;
- [`ARCHITECTURE_TECH_STACK_AND_STORAGE.md`](ARCHITECTURE_TECH_STACK_AND_STORAGE.md) —
  short architecture, technology, and storage reference.

## Repository contents

- `input_guardrails/`: runtime pipeline, adapters, model setup and automated tests.
- `.venv/`: the local Python environment used by core.
- `eval/`: reproducible threshold/model evaluation and historical evidence.
- `firewall_tests/`: conformance cases, runners and historical results.
- `data/` and `input_guardrails/data/`: local logs/state and downloaded models; never commit them.

Runtime logs are local files, not test fixtures. Evaluation artifacts are retained
separately so threshold choices and published security findings remain reproducible.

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
required by the model runtime but is intentionally absent from `requirements.txt`, because a
generic PyTorch requirement can download CUDA-related packages. Installing only
`requirements.txt` or running only `pip install -e .` does not install PyTorch and
is not a complete firewall setup. The project uses `requirements.txt` through
`pyproject.toml` for its remaining dependencies, including the pinned spaCy
`en_core_web_sm` wheel.

The configured Horizon injection checkpoint and Gravitee BERT entity checkpoint
are stored under `input_guardrails/data/models/`. The application uses the model
paths and NER backend configured in its environment; see `.env.example`.

The standalone vault uses the OS keyring by default: Linux Secret Service, macOS
Keychain, or Windows Credential Vault. `DB_KEY_BACKEND=file` explicitly selects
restricted key files in `DB_KEY_DIR` for headless hosts and containers. The core-managed
worker uses IPC to core for vault storage; it never opens its own database.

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

The caller supplies five required fields (plus optional `wallet_address`, `seed_review_approved` and `contact_names`):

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
            # seed_review_approved=True only after the user confirmed a seed-word review
            # contact_names=["alice"]   # the signed-in user's phonebook names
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
sanitized text and `requires_review` is true; the current core only shows a warning and continues, so any real review gate must be added by the caller. Never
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

## Phonebook resolution

Phonebook and placeholder resolution is implemented in the TypeScript core over the
same vault. The Python `SQLiteVault` exposes only `resolve()`, `diagnostics()` and
`close()`; the separately packaged `session-resolve-tool` and its `ResolveStore`
interface that older versions of this README described are not part of this
repository and are not implemented by this code. Input Guardrails only produces
session-scoped mappings.

## Processing behavior

### Stage 1 — canonicalization

Enforces the 64 KiB input bound, applies NFKC, removes configured invisible Unicode,
sets spoofing flags, and creates bounded scan-only decoded candidates for Base64,
hexadecimal text, URL encoding, HTML entities, and hidden Unicode.

### Stage 2 — secret detection

Scans canonical and decoded views for BIP-39 word runs, contextual recovery text,
passwords, API and session credentials, keystore JSON, and private-key formats.
A complete 64-hex candidate is first converted to an address locally with `eth_keys`.
If it matches the authenticated connected wallet, Stage 2 blocks even when the text
calls it a transaction hash. Nonmatches follow the existing nearby private-key and
transaction-hash word rule. Neither the candidate nor derived address is logged.
Twelve consecutive BIP-39 words after scan normalization block, even when a user
previously confirmed the prompt. For a USER prompt with 12 or more dispersed BIP-39
words, the core requests confirmation and retries the same prompt with
`seed_review_approved=True`. Approval does not skip secret scanning. EXTERNAL text
has no confirmation path. Ordinary wallet English contains many BIP-39 words, so
the dispersed-word review may also appear on harmless messages. USER history is scoped by `(user_id,
session_id)` and retained only in bounded process RAM; EXTERNAL text never enters it.
After scanning the original text for secrets, Stage 2 also finds whole contact names
from the signed-in user's phonebook. It passes those matches to Stage 3 in memory.

### Stage 3 — entity preparation

Entity detection merges Stage 2 phonebook matches with its own matches and prepares
category markers for the classifier without writing to the vault. A saved phonebook
name becomes `<Placeholder_ContactNameN>` (`contact_name`); a person name detected only
by Gravitee becomes `<Placeholder_PersonNameN>` (`person_name`). Each category has its own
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
  G --> H[contact_name: Placeholder_ContactName counter]
  G --> I[person_name: Placeholder_PersonName counter]
  H --> J[Sanitized prompt to agent]
  I --> J
  J --> K{Recipient reference?}
  K -->|contact_name| L[Resolve using phonebook]
  K -->|person_name| M[Ask user for ENS name or wallet address]
```

Older `<Placeholder_NameN>` and `<Placeholder_Contact_nameN>` values remain readable
as legacy contact references. They cannot be reliably reclassified retroactively.

### Stage 4 — prompt injection classification

The verified local Horizon model classifies temporarily masked visible
and decoded views after entity detection. It uses overlapping token windows (510 content tokens, 64 overlap, at most 64 windows per request) and
the maximum MALICIOUS probability. Input is never truncated: text that needs more than 64 windows is blocked (`MODEL_WINDOW_LIMIT`).

| Source | SUSPICIOUS | BLOCK |
|---|---:|---:|
| USER | `>= 0.9963` | `>= 0.9996` |
| EXTERNAL | `>= 0.8932` | `>= 0.965` |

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
the two-class label mapping, and the supported ModernBERT configuration before the worker
reports ready.

## Compute budget (summary)

The saved 4 December evaluation measured the Horizon/Gravitee pair on the reference CPU. These solo Python-class measurements exclude Core, network, LLM and wallet time. Method, tables, memory and reproduction command are in
[`../docs/spec/firewall.md`](../docs/spec/firewall.md) section 10.

| Item | Measured |
|---|---|
| Model on disk | Horizon about 1.2 GB (`model.safetensors` 1.15 GiB); BERT-small-PII 110 MB |
| Resident memory | 1,974 MB peak (evaluation process with both models, `eval/result_final/runs/final_bert_horizon/env.json`) |
| Cold start | model load 9.88 s (BERT 3.21 s, Horizon 6.67 s) |
| Latency, typed prompt < 1 KB | 62.6 ms p50, 107.2 ms p95 |
| Latency, EXTERNAL 1–4 KB / 4–12 KB / over 12 KB | 620.6 ms / 1,976.5 ms / 8,923.6 ms median in the solo benchmark |
| Concurrency | one worker, one request at a time; the core also runs a second worker inside the MCP process |
| Limits | 64 KiB input, 64 model windows, timeouts: model load 180 s, inference 90 s, request 120 s (Python), RPC 150 s (core) |

## Tests

Run all implemented tests (the venv has no `pytest`; the suite uses `unittest`):

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

Observed 1 December 2026: **50 tests, all passed** in about 19 s (22 pipeline-order/contract tests, 9 entity tests, 8 vault tests, 4 session-counter tests, 4 model runtime tests, 3 real-model end-to-end tests). They check contracts and ordering, not classifier accuracy. Stage 1 and Stage 2 have no dedicated unit tests. Earlier versions of this file quoted "18 passed" and a 71-case smoke run; `tools/run_smoke.py` is not in the repository, so that run cannot be reproduced here.

An ALLOW result is not authorization for a wallet, transaction, tool, or other
downstream action.

See [`../docs/spec/firewall.md`](../docs/spec/firewall.md) section 9 for the known issues
(for example: the seed-word review can count ordinary wallet words).
