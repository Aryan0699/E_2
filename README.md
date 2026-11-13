# Input Guardrails

A modular Python input-security component with exactly four stages: canonicalization,
secret detection, entity replacement backed by an encrypted vault, and real local
Horizon prompt-injection classification. It returns structured results for inspection.
No main LLM, wallet execution, tools, OCR, crawling or ingestion is connected.

For the complete request flow, state lifecycle, test coverage, current results, and
step-by-step reproduction instructions, see
[`IMPLEMENTATION_AND_TESTING_GUIDE.md`](IMPLEMENTATION_AND_TESTING_GUIDE.md).

## Installation

```bash
python3 -m venv .venv
# CPU installation avoids downloading unused GPU runtimes.
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m spacy download en_core_web_sm
.venv/bin/python -m input_guardrails.scripts.check_vault
.venv/bin/python -m input_guardrails.scripts.download_models
.venv/bin/python -m input_guardrails.scripts.check_runtime
```

Dependencies include the real BIP39 wordlist/checksum library, SQLCipher, Python
keyring, Presidio/spaCy, ENSIP-15 normalization, Ethereum Keccak/checksum utilities,
phone validation and email validation. Runtime NER loads the installed local model;
it does not download missing models. A different installed model may be configured
with `Settings(nlp_model=...)`. The small English model is a practical baseline,
not a claim of detection accuracy.

The current vault filesystem lifecycle targets Linux/POSIX (`fcntl`, `O_NOFOLLOW`,
Unix permissions). It requires a functioning OS secure credential backend. On Linux,
run under the user's unlocked Secret Service/D-Bus desktop session. The sandbox in
this environment cannot access that session; real initialization passed outside it.
There is no plaintext/file-key fallback and no encryption key in environment files.
A missing key for an existing vault is an error; a replacement key is not generated.

## Project layout

- `core/`: request/stage types, enums, adapter protocols, safe exceptions.
- `config/`: centrally configured limits, model paths, TTLs and thresholds.
- `stages/`: exactly four processing stages.
- `adapters/storage/`: SQLCipher encryption and eight-table transactional vault.
- `adapters/key_store/`: OS secure credential retrieval and verified key creation.
- `adapters/entity_detector/`: Presidio PERSON model and validated PII/Web3 recognition.
- `security/`: deterministic validators, patterns and overlap resolution.
- `adapters/injection_classifier/`: real Horizon/PyTorch worker behind a protocol.
- `output/`: response types and the single response builder.
- `audit/`: structured, rotating metadata-only JSONL logging.
- `core/pipeline.py`: four-stage orchestration, limits, deferred commits and cleanup.
- `main.py`: public composition factory; `bootstrap.py`: vault/entity helpers.
- `scripts/check_vault.py`: real encryption/keyring/schema/permissions checks.
- `tests/`: focused direct-lookup storage checks, remaining test scaffolds and validation report.

## Public API

Create one guardrail per application instance and reuse it across prompts. Application
code supplies `prompt` and an authenticated `user_id`, and assigns the origin tag.
The public processing method accepts exactly `prompt`, `user_id`, and `tag`.

```python
from input_guardrails import create_guardrail

def main():
    # prompt and user_id come from your application.
    with create_guardrail() as guardrail:
        guardrail.classifier.load()  # Optional warm-up before accepting requests.
        result = guardrail.process(prompt=prompt, user_id=user_id, tag="USER")
        output = result.to_dict()
        # Inspect output. SUSPICIOUS requires an explicit downstream review decision.
        guardrail.clear_user_context(user_id)  # When this user's session ends.

if __name__ == "__main__":
    main()
```

Use the Python main guard in executable scripts: inference uses a spawned process.
Initialization of the vault, keyring or local PERSON model raises a safe-code
`GuardrailError` if unavailable. Classifier loading is lazy by default: a model
failure during processing returns BLOCK. Invalid API argument/tag types raise safe
argument errors; critical processing/resource failures return BLOCK.

Responses contain trace/user IDs, the original tag, status, verdict, flags, reason,
risk and injection probability when available. ALLOW/SUSPICIOUS include the exact
sanitized prompt and placeholder/category/tag metadata; original entity values are
never returned in metadata. SUSPICIOUS sets `requires_review=True`. BLOCK sets
`blocked=True`, identifies its stage, and omits sanitized text and placeholders from
`to_dict()`. EXTERNAL remains lower-trust data for every verdict. ALLOW does not
authorize tools or wallet operations.

Only ALLOW/SUSPICIOUS commits pending entity mappings. A concurrent mapping conflict
returns BLOCK with a retry reason; callers can submit a fresh request. There are no
automatic retries that would duplicate cross-turn history. No write lock is held
during inference. `close()` clears USER history and closes the worker, vault and logs.

## Stage 1: canonicalization

NFKC normalization, invisible/control removal, whitespace handling and spoofing
indicators produce separate clean and scan views. Bounded scan-only candidates use
Base64/Base64URL, hex, URL, HTML and hidden-Unicode decoding. Source offsets refer to
clean_text and remain in RAM. Hidden Unicode is inspected before removal. Nested
Unicode smuggling inside decoded content currently fails closed.

Spoofing flags remain indicators; they do not independently decide the verdict.
Literal input placeholders do not establish vault mappings or authorization.
Decoded instructions never get appended to clean output. Stage 2 scans meaningful
decoded candidates. Stage 3 sanitizes candidates independently; if one contains an
entity, its linked source region is replaced with `<REDACTED_ENCODED>`. Ambiguous
or empty source regions block. Protected entities found at nested decode depth two
currently BLOCK because intermediate source views cannot be safely rewritten. Unicode source redaction can cover the containing
line, intentionally sacrificing readability for safe neutralization.

## Stage 2: secret detection

Uses the real English BIP39 wordlist. Valid-checksum phrases block; explicit recovery
context with six consecutive wordlist words inside a 12-token side window also
blocks. Other detectors cover keystore JSON, credential patterns,
password assignments and contextual hexadecimal private-key candidates.

64-digit hex without transaction context, or with private-key context, blocks.
Transaction wording is a heuristic, not proof that a candidate is harmless.
Partial/invalid mnemonic detection and credential patterns are not complete and
can yield false positives or negatives.

USER history retains five successful Stage-2 normalized turns, including turns
that might later be blocked by Stage 4. It is synchronized, process-local, bounded,
and must be explicitly cleared at session end. EXTERNAL turns never enter it.
Cross-turn detection currently supports plain phrase-like continuations, not encoded
fragments spread across turns. Python reference cleanup does not guarantee memory
zeroization; deployment must handle swap/core-dump policy if required.

## Stage 3 and placeholder reuse

Recognition covers ENS names (default `.eth` suffix), Ethereum addresses, contact
names, emails, phones (default region IN), Aadhaar/PAN format/checksum candidates,
Luhn-validated payment cards, and transaction-hash-shaped values. No DNS, ENS
resolution or RPC calls are used. These checks do not establish ownership, issuance
or on-chain existence. Additional identity formats require explicit validators.

Configure address-book aliases per user through `Settings(contact_aliases=...)`:
user IDs map to alias-to-canonical-contact dictionaries. Alias matching is exact
with case-insensitive word boundaries. PERSON NER defaults to 0.85 confidence;
ambiguous common names require 0.95. Uncertain names are skipped. Numeric monetary
values with recognized currency/token units and percentages are excluded from
numeric recognition. Additional token symbols and ambiguous bare numeric values
need real-data validation; no amount mappings or tables are created.

Identity is `(user_id, tag, category, normalized_value)`:

- Every occurrence in one request uses the same request-local mapping.
- A later prompt reuses the stored placeholder while its mapping is unexpired.
- USER and EXTERNAL have separate mappings and USER/EXT placeholder suffixes.
- Different users are isolated; expired mappings produce fresh identifiers.
- Names/addresses are normalized per category. Email local-part case is preserved.

Placeholder IDs are random 128-bit decimal identifiers with category/origin prefixes,
not sequential counters. Stage 3 prepares all mapping values in RAM and performs no
new mapping writes. `commit_after_verdict(prepared, actual_stage4_verdict)` permits
short atomic commits only for ALLOW/SUSPICIOUS; BLOCK discards the preview.

Concurrent commits that find a different valid placeholder roll back completely
with `MAPPING_CONFLICT_RETRY`. Expiry during inference also requires a fresh scan.
The pipeline returns BLOCK on conflicts; the application may submit a fresh request. It must not
substitute identifiers after classification or return the stale preview. No write
lock remains held during model inference. The current vault rejects conflicts
rather than attempting post-classification reconciliation.

## Vault and expiry

Runtime database: `input_guardrails/data/vault.db`, directory `0700`, file `0600`.
Exactly eight entity tables store canonical original values, placeholders, users,
tags and UTC timestamps under SQLCipher page encryption. Entity lookup compares
`user_id`, `tag`, and canonical `original_value` directly. Each category has its own
table, so category is also part of the mapping scope. A composite UNIQUE constraint
on `(user_id, tag, original_value)` creates the indexed lookup and prevents duplicate
identities. Placeholder uniqueness and a separate expiry index are retained.

| TTL | Tables |
|---|---|
| 15 days | ethereum_names, public_addresses, contact_names |
| 1 day | email_addresses, phone_numbers, indian_identity_numbers, payment_cards, transaction_hashes |

TTLs are configurable through `Settings.entity_ttl_days`. Reads never return expired
rows. `vault.cleanup(datetime.now(timezone.utc))` deletes expired rows across all
eight tables; no background scheduler is required. Existing mappings do not receive
a sliding TTL refresh on reuse. Expiry is strict: `expires_at > now` is valid;
exactly at expiry, the mapping is not reused. Comparisons are case-sensitive on the
already normalized value: ENS/address/hash values are canonicalized by the detector,
phones use E.164, card/identity formatting is normalized, and email local-part case
is intentionally preserved. The vault does not lowercase arbitrary strings.

Legacy HMAC-lookup schemas are migrated automatically in one encrypted transaction
when opened, preserving IDs, canonical values, placeholders and timestamps. The old
lookup column is removed. Conflicting duplicates or unsupported schemas fail closed;
no records are silently merged. Migration/expiry removal is logical deletion, not
physical erasure of old pages. The database-path credential identifier and audit-user
HMAC are unrelated to entity lookup and remain in place.

Rollback journals contain encrypted pages; temporary storage is in memory and
WAL is disabled in this implementation. Expiry deletion is logical deletion, not a
guarantee of physical erasure from backups/filesystem snapshots.

OS credentials are scoped by the canonical absolute database path. Moving the vault
requires deliberate key migration. Do not delete its OS credential while retaining
the database. Keys, spans, raw segments and mapping original values must never be
logged or serialized into response metadata. Text-bearing dataclasses suppress repr;
they are still internal objects, not public response models.

## Configuration and validation

Defaults: 64 KiB input, 64 decode attempts, two decode levels, decoded bytes bounded
by 256 KiB and four times input size, 90% printable decoded text, 1 MiB aggregate
history, at most 1,024 users with IDs up to 1,024 UTF-8 bytes, 512 aggregate entity
matches, 64 aggregate model windows and one concurrent inference worker. Settings may be supplied
explicitly or through the non-secret environment overrides in `.env.example`. The
factory reads exported variables; `.env` files are not loaded automatically. Excessive work fails closed.

Stage 4 uses exact USER 0.50/0.75 and EXTERNAL 0.30/0.50 thresholds.
SUSPICIOUS requires review. ALLOW is not authorization for wallet/tool operations;
EXTERNAL always remains lower-trust data.

Actual executed checks are recorded in `input_guardrails/tests/VALIDATION.md`.
The original smoke baseline remains historical. Focused storage tests now exercise
real SQLCipher/keyring-backed disposable databases, normalized entity fixtures and
Stage-3 component behavior; they do not fabricate classifier predictions or claim
injection accuracy. They cover lookup indexes, uniqueness, scoped reuse, exact expiry,
cleanup, concurrent commits, and migration preservation/rollback. Run them with:

```bash
.venv/bin/python -m unittest input_guardrails.tests.unit.test_storage -v
```

An inaccessible OS keyring skips the storage test class; skips are not passes.
Classifier effectiveness and full-pipeline behavior still require separate evaluation.

## Stage 4: local Horizon classifier

`Horizon-Labs/prompt-injection-guard-base` is the only implemented classifier. The
one-time downloader resolves a revision to an immutable commit and writes a SHA256
manifest. It downloads only tokenizer/config and PyTorch safetensors artifacts,
with no ONNX files. Re-running verifies the existing pinned installation. To choose
another revision, download to a new directory with `--revision SHA --output PATH`
and supply `Settings(model_path=PATH)` to `create_guardrail(settings)`.

Runtime verifies the manifest and loads with `local_files_only=True`, safetensors
and `trust_remote_code=False`. The model stays loaded in a persistent subprocess.
It rejects incomplete/mismatched checkpoint weights and requires SAFE/INJECTION
labels. Risk is `softmax(logits)[INJECTION index]` under `torch.inference_mode()`,
never the winning-label confidence. All sanitized clean/decoded views use overlapping
windows, with max aggregation and a request-wide window cap. Overflow scanning
covers the complete input; it never silently truncates and returns success.

Defaults: 2,048-token windows, 256-token overlap, four CPU threads, 180-second model
load deadline, 90-second inference deadline and 120-second processing budget checked
between stages. Native model work is isolated in a killable process; timeout,
worker crash/OOM, invalid scores and incomplete scans BLOCK. Earlier stages are
bounded by bytes/matches and checked at stage boundaries, not forcibly interrupted.
Warm up the model before requests if startup could consume the request budget.

Each pipeline instance admits one active request and serializes model work, staying
within the configured inference concurrency upper bound. A busy instance returns
BLOCK rather than building an unbounded internal queue. Larger deployments need an
application-level worker pool; each worker has its own RAM history. This model has
about 308M parameters and requires substantial memory; GPU support is configurable
but has not been verified here. The classifier protocol permits future replacement;
no alternative model or fake implementation is bundled.

## Tested Horizon runtime

The adapter is pinned to Transformers 5.17.0, tokenizers 0.23.3, Hugging Face Hub
1.33.0, safetensors 0.8.0 and PyTorch 2.15.0 (official CPU/CUDA build suffixes are
accepted). `requirements.txt` and `config/model_runtime.py` record the tested stack.
Restart an already-running application/model worker after upgrading dependencies.

The checkpoint uses nested `rope_parameters`. Transformers 4.57.6 retained that
metadata but initialized sliding-attention frequencies using the legacy local
value 10000 instead of the declared 160000. The tested runtime initializes both
full and sliding frequencies from the pinned configuration without editing model
files or their manifest. Version checks alone are not the sole defense: model
loading also validates layer layout, attention windows, normalization/pooling
settings, and the actual initialized rotary-frequency buffers. Incompatible or
drifted runtimes fail closed with safe MODEL_RUNTIME/MODEL_CONFIG reason codes.

Real-model checks can be run with:

```bash
.venv/bin/python -m unittest input_guardrails.tests.unit.test_stage4 -v
.venv/bin/python tools/check_transformers_compatibility.py --output smoke_reports/transformers_compat_check.json
```

The diagnostic reads authorized synthetic cases from the supplied smoke dataset;
pass its location explicitly with `--dataset PATH`. It
compares actual adapter probabilities against independent direct Transformers
inference, including a repeated supplied benign input that forces overlapping
windows. It contains no invented classifier scores or accuracy claims. Original
clean synthetic views are offline controls, not a production raw-PII inference path.
The corrected runtime changes some scores; it does not fix the separately measured
placeholder-format effect, missed names, or cross-turn mnemonic issue by itself.

## Audit logging

`input_guardrails/logs/guardrails.jsonl` holds one metadata-only JSON object per
request. Rotation defaults to 10 MiB and five adjacent numbered backups. Directory
permissions are 0700; logs/lock files are 0600. A POSIX file lock coordinates writes
and rotation across instances. Logging never uses exception tracebacks or arbitrary
input dictionaries. Events include trace ID, per-instance HMAC user reference, tag,
stage, verdict/reason, score/risk, flags, mapping category counts, duration and model
revision. The pseudonym key is random per instance and remains in RAM, so references
are not stable across restarts.

No raw prompts, decoded text, original entity values, spans or credentials are logged.
Audit-write failure preserves the security verdict and adds `audit_unavailable` to
the returned flags. Logs are independent of vault storage; no secret-bearing error
details are exposed.

## Runtime verification

`check_runtime` initializes the real adapters and loads the local checkpoint without
invented prompts. To process authorized real text, pipe it into
`.venv/bin/python -m input_guardrails.scripts.check_runtime --stdin --tag USER`.
This prints safe result metadata only. It is a diagnostic, not a benchmark or a
claim of complete protection. The storage unit tests contain synthetic format/mapping
fixtures; the other test modules remain scaffolds. No fake classifier predictions or
accuracy claims are used.
