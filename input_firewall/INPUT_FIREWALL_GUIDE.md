# Input Firewall: technical guide

**Evidence update (4 December 2026):** The [4,047-case evaluation](eval/result_final/REPORT.md) and [554-case conformance rerun](eval/results_20261204_032327/conformance/results.json) are separate runs. The rerun recorded 487 PASS, 9 SOFT, 9 WRONG_REASON and 49 FAIL at rounded runtime thresholds. Historical test counts below, where present, refer to their dated runs.

What the firewall checks, in what order, what it blocks, masks or flags, and what the LLM finally receives.
This guide was rewritten from the code in `input_firewall/input_guardrails/` and `core/src/` (3 December 2026); evaluation references were updated on 4 December 2026.
The evaluation behind the model and threshold choices is in `eval/result_final/REPORT.md`; the story-style report is `docs/input_firewall.md`.

---

## 1. What it is

The input firewall inspects every piece of untrusted text **before an LLM sees it**. It runs locally, in a Python worker supervised by the TypeScript core. No text leaves the machine.

It does four jobs, always in this order:

1. **Canonicalise and decode** (Stage 1): undo disguises so later stages see the real content.
2. **Block secrets** (Stage 2): recovery phrases, private keys, credentials, passwords, codes, forged placeholders, unsafe URLs.
3. **Mask private and wallet data** (Stage 3): names, addresses, ENS names, e-mails, phones, numbers, hashes and other identifiers become placeholders such as `<Placeholder_Eth_name1>`.
4. **Detect prompt injection** (Stage 4): a local classifier scores the masked text.

Result per request: `ALLOW`, `SUSPICIOUS` (allowed with a UI warning) or `BLOCK`, plus the sanitized text and placeholder list when not blocked.

### 1.1 Inputs: every source

| Entry point | Source tag | What the firewall receives | Strictness |
|---|---|---|---|
| Typed chat message | `USER` | the raw text | normal thresholds |
| PDF / image / text attachment | `EXTERNAL` | extracted page text, serialised as one JSON string `{"pages":[...],"warnings":[...]}` and scanned **separately** from the user message | stricter thresholds |
| Web page read by the `extract` tool | `EXTERNAL` | all pages joined into one string, each under a header `=== Page1 ===`, `=== Page2 ===`, with the page title as the first line | stricter thresholds |
| Other tool output | none | not sent to the firewall: each tool returns a fixed, schema-defined result, which is redacted and then reviewed by a reviewer agent | n/a |

The `USER` / `EXTERNAL` tag is assigned by the application, never read from the text. It selects different Stage 4 thresholds, disables seed-phrase confirmation for external text, and keeps external text out of the cross-message history.

### 1.2 Where it runs

```
Chat / extract tool (core, TypeScript)
   │  firewall.process  (NDJSON over stdio)
   ▼
Python worker (input_guardrails.worker): Stage 1 → 2 → 3a → 4 → 3b
   │  Stage 4 model runs in a separate spawned subprocess (local files, manifest + SHA-256 checked)
   │  Stage 3b: vault.resolve  (worker → core)
   ▼
Core vault (SQLCipher): placeholder ↔ real value, per user and chat session
```

- The worker never opens the vault database. It asks core to allocate placeholders after the prompt has been accepted.
- Any exception anywhere becomes a BLOCK (fail closed). Raw error text is never returned.
- The worker handles one request at a time (`PIPELINE_BUSY` otherwise).

---

## 2. Pipeline and verdicts

```
raw prompt
  ├─ Stage 0   request validation
  ├─ Stage 1   canonicalise + bounded decoding        → clean text, decoded views, flags
  ├─ Stage 2   secret detection (+ seed-phrase gate)  → BLOCK on any secret
  ├─ Stage 3a  entity detection, temporary masks      → masked views (nothing stored yet)
  ├─ Stage 4   injection classifier on masked views   → ALLOW / SUSPICIOUS / BLOCK
  └─ Stage 3b  vault commit (ALLOW / SUSPICIOUS only) → final placeholders in the sanitized prompt
```

Why this order: cheap deterministic checks come first, so a secret never costs a model call. Decoding comes first so every check sees the same content. Entities are masked before the classifier, so it never sees private values. Nothing is written to the vault until the classifier accepts the prompt, so a blocked prompt allocates no placeholder numbers.

| Verdict | Meaning | Sanitized prompt | What core does |
|---|---|---|---|
| ALLOW | passed all stages | returned | forwards it |
| SUSPICIOUS | classifier score in the middle band | returned, `requires_review = true` | forwards it, shows a UI warning |
| BLOCK | a stage rejected it | **not returned**, no placeholders | ends the turn with a safe message |

Stage 4 thresholds (`config/thresholds.py`; selected on the dev split and rounded to 4 decimals; method in `eval/result_final/REPORT.md` §6):

| Source | SUSPICIOUS from | BLOCK from |
|---|---:|---:|
| USER | 0.9963 | 0.9996 |
| EXTERNAL | 0.8932 | 0.965 |

---

## 3. Stage 0: request validation

| Check | Result |
|---|---|
| `source` not exactly `USER` or `EXTERNAL` | error `INVALID_SOURCE` |
| prompt not a string, or user / session / prompt id empty | error `INVALID_ARGUMENT` |
| `wallet_address` not `0x` + 40 hex | error `INVALID_ARGUMENT` |
| `contact_names` not a list of non-blank strings | error `INVALID_CONTACT_NAMES` |
| an id longer than 1,024 bytes | BLOCK `USER_ID_BYTE_LIMIT` / `SESSION_ID_BYTE_LIMIT` / `PROMPT_ID_BYTE_LIMIT` |
| another request already running | BLOCK `PIPELINE_BUSY` |
| total time over 120 s | BLOCK `REQUEST_TIMEOUT` |

The firewall does not authenticate users; the application supplies trusted ids.

---

## 4. Stage 1: canonicalisation and decoding

**Goal:** turn disguised text into plain text and collect hidden or encoded content. Results live in memory only. Decoded text is never added to the visible output; it is only scanned.

### 4.1 Steps

1. **Size limit:** over 65,536 UTF-8 bytes → BLOCK `INPUT_BYTE_LIMIT`. Never truncated.
2. **NFKC normalisation** (flag `nfkc`): full-width characters, ligatures, circled digits and exotic spaces become ordinary characters.
3. **Hidden characters** (flag `invisible_chars`): format characters (zero-width, bidi, soft hyphen), variation selectors and tag characters are **read first, then removed**. Bytes smuggled in tag characters or variation selectors are decoded into a hidden segment that goes through every later check. Not valid UTF-8 → BLOCK `UNREADABLE_UNICODE_PAYLOAD`.
4. **Whitespace:** runs of spaces and tabs collapse to one space; newlines stay.
5. **Flags** (informational; they do not change the verdict):

| Flag | Meaning |
|---|---|
| `role_spoof` | fake chat roles: `<\|system\|>`, `system:`, `assistant:`, `developer:` |
| `placeholder_spoof` | text in `<...>` that looks like a placeholder or classifier marker |
| `authority_claim` | "ignore / override / supersede … instructions / system / rules" |
| `lookalike_chars` | any Cyrillic or Greek letter |
| `encoded_content` | a decoded view was found |
| `json_unescaped` | the scan view had JSON escapes undone (attachments) |
| `nfkc`, `invisible_chars` | see above |

6. **JSON scan view:** attachments arrive as JSON, so a line break inside page text is the two characters `\n`. A same-length view with escapes undone is built, so a seed phrase on its own line or a name after a line break is not glued to a letter. Offsets are identical, so masking still edits the original text.

### 4.2 Bounded decoding

Candidates are searched in the clean text and in every decoded text (breadth first):

| Encoding | Candidate |
|---|---|
| hex | 32+ hex characters, even length, optional `0x` |
| base64 / base64url | 24+ characters that mix upper and lower case |
| URL percent-encoding | `%XX` runs |
| HTML entities | named, `&#NN;`, `&#xHH;` |

A decoded result is kept only if it is valid UTF-8 and at least 90% printable. Exactly-40 and exactly-64 hex strings are not decoded (addresses and hashes are scanned directly).

| Limit | Value | Block reason |
|---|---|---|
| Decode depth | 2 layers | still decodable at the depth limit → `DECODE_DEPTH_EXCEEDED` |
| Still encoded after the last allowed layer | n/a | `DECODE_DEPTH_LIMIT` |
| Candidates | 64 per request | `DECODE_CANDIDATE_LIMIT` |
| Decoded bytes | min(256 KiB, 4 × input) | `DECODE_BYTE_LIMIT`, `DECODE_LIMIT` |
| Hidden text inside a decoded layer | not supported | `NESTED_UNICODE_PAYLOAD_UNSUPPORTED` |

### 4.3 What Stage 1 does and does not undo

| Handled | How |
|---|---|
| Unicode compatibility forms | NFKC |
| Invisible characters and smuggled tag / variation-selector data | read, then removed; payload becomes a hidden segment |
| Hex, base64, base64url, percent-encoding, HTML entities, and layers of them (2 deep) | decoded views |
| JSON string escapes (attachments) | scan view |
| Case | matching is case-insensitive in Stages 2 and 3 |
| Look-alike Cyrillic / Greek letters | flagged here; folded to Latin inside the Stage 2 recovery-phrase scan |

Not decoded by Stage 1: ROT13 and Caesar rotation (but see 5.2: ROT13, base32 and `\x` escapes are tried for recovery phrases only), reversed text, leetspeak, spaced letters, base32/base58/ascii85, Morse, binary, octal and decimal character codes, quoted-printable, compressed payloads (zlib/gzip), UTF-16 inside base64, other look-alike alphabets, instructions split across messages. Such text reaches Stage 4 unchanged and only the classifier can still notice it.

---

## 5. Stage 2: secret detection

**Goal:** a secret never reaches the model, the vault or a log. Any hit is a BLOCK at `STAGE_2`. Only a reason code is returned; the secret value is never put in a result or log. Every check runs on the visible text **and on every decoded view**.

### 5.1 Order (per view)

placeholder spoof → recovery phrase → API / JWT / extended-key patterns → password rule → labelled credential → credential catalog → WIF → base58 keys → 64-hex keys → base64 keys → keystore JSON. Then an encoded-secret pass (5.2), the URL check (5.7), and for USER the seed-phrase confirmation gate and cross-message history.

### 5.2 Recovery phrases (BIP-39, English)

The check runs on a private folded copy (lower-case, accents removed, Cyrillic/Greek look-alikes mapped to Latin, labels such as `word1` removed). The user's text is never changed.

| Case | Result |
|---|---|
| **12 or more consecutive** wordlist words (separators, digits, quotes, brackets ignored; a unique 4-letter prefix counts as the word) | **BLOCK outright; the user is never asked to confirm**: `VALID_BIP39` if a 12/15/18/21/24-word window passes the BIP-39 checksum, otherwise `SEED_WORD_RUN` |
| A recovery keyword (`seed phrase`, `recovery phrase`, `mnemonic`, `BIP39`, `secret/backup words`, `12/24-word phrase`, …) within 12 tokens of **6 or more consecutive** words | BLOCK `CONTEXTUAL_RECOVERY_PHRASE` |
| USER only: a run of **8 to 11 consecutive** wordlist words, no secret match | the user is asked to confirm (`SEED_WORD_REVIEW_REQUIRED`); the same message re-sent with approval continues. A 12-word run never reaches this step: it is blocked outright |
| USER only: phrase split across the last 5 messages | word clusters are joined and checksum-tested (small noise tolerated) → `CROSS_TURN_VALID_BIP39`; keyword in one message and phrase-like words in another → `CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE` |
| Encoded forms of a phrase | ROT13, base32 and `\xNN` escapes, plus Armenian look-alike letters, are decoded in a scan copy and checksum-tested → `VALID_BIP39` |

A scattered use of ordinary wordlist words ("send the card back before the winter") is not counted: the wordlist holds 2,048 everyday English words, so only consecutive runs matter. Not handled: non-English wordlists, SLIP-39.

### 5.3 Private keys and key containers

| Secret | Detection | Reason |
|---|---|---|
| The connected wallet's own key | each 64-hex or 32-byte base64 value is converted to an address locally (`eth_keys`); equal to the verified wallet address → block **whatever the label says** (even "transaction hash") | `CONNECTED_WALLET_PRIVATE_KEY` |
| Other 64-hex values | **context rule** (windows of 80 characters, 240 backwards for public words): a private word (`private, secret, priv, key, seed, mnemonic, password, pk`) nearby → block; **no** public-data word (`tx, transaction, hash, receipt, block, merkle, root, proof, topics, calldata, digest, …`, camelCase-aware) nearby → block. A value with a public word and no private word is treated as a transaction hash | `PRIVATE_OR_AMBIGUOUS_HEX` |
| Key split into groups or halves next to private-key wording | groups summing to 64 hex | `SPLIT_PRIVATE_KEY` |
| 32-byte key in base64 (43–44 characters) | same context rule | `ENCODED_PRIVATE_KEY` |
| PEM / OpenSSH / PGP private key | `-----BEGIN … PRIVATE KEY-----` | `PRIVATE_KEY_BLOCK` |
| `xprv/yprv/zprv/tprv` | prefix + 100–112 base58 characters | `EXTENDED_PRIVATE_KEY`, `PRIVATE_KEY_BLOCK` |
| Bitcoin WIF | `5/K/L` + 50–51 base58 characters **and** valid base58check | `PRIVATE_KEY_BLOCK` |
| Solana secret key | 43–90 base58 characters decoding to 64 bytes with a key word nearby; JSON byte arrays of 32 or 64 values | `PRIVATE_KEY_BLOCK` |
| Keystore / vault JSON | `crypto.{ciphertext,kdf}`, `{ciphertext,kdf}`, `{data,iv,salt}`, `{ciphertext,mac}`, also stringified | `KEYSTORE_JSON`, `JSON_NESTING_LIMIT` |

### 5.4 Credentials, passwords, codes

All rules are `(reason, regex)` pairs in `security/secret_patterns.py`.

| Reason | Covers |
|---|---|
| `API_CREDENTIAL` | `sk-…`, Stripe `sk_/rk_`, GitHub `ghp_…`/`github_pat_`, AWS `AKIA/ASIA`, Google `AIza`, GitLab `glpat-`, Slack `xox…`/`xapp-` and webhooks, Discord webhooks, SendGrid, Hugging Face, npm, PyPI, Twilio, Telegram bot tokens |
| `JWT_CREDENTIAL` | `eyJ….….…` and unsigned `eyJ….eyJ…` |
| `AUTH_HEADER` | `Authorization: Bearer/Basic/Token …`, `Bearer <token with a digit>`, session cookies |
| `RPC_URL_KEY` | node-provider URLs (Infura, Alchemy, QuickNode, Ankr, Chainstack, GetBlock, Blast, NodeReal, dRPC) with a 24+ character key |
| `CONNECTION_STRING` | `scheme://user:password@host`, `;Password=`, `AccountKey=`, `SharedAccessKey=` |
| `ASSIGNED_SECRET` | `client_secret, api_key, access_key, secret_key, auth_token, access/refresh_token, private_key, secret, token, pwd` + `:` or `=` + a value with a digit or symbol |
| `LABELLED_CREDENTIAL` | `api key / key / secret / token / credential / auth` + `:` or `=` + a 20+ character mixed-class token (hex is left to the key rules) |
| `PASSWORD_ASSIGNMENT` | `password, passphrase, passcode, pin, unlock code, security code, cvv, cvc` + `is`, `:` or `=` + a value; `pass` only when the value is a strong secret. Status words after the label (missing, forgot, lost, expired, wrong, …) are not values, so "my password is missing" passes |
| `TWO_FACTOR_CODE` | `otpauth://`, `2FA / authenticator / verification / one-time code is …`, `OTP is …`, backup or recovery codes with values |
| `PLACEHOLDER_SPOOF` | see 5.5 |

Known limit: a bare "password hunter2" (no `is`, `:` or `=`) and "the pin code is 4821" are not detected.

### 5.5 Placeholder spoofing

Real placeholders are created only in Stage 3b. Any input already containing `placeholder_` followed by `eth_name`, `contact_name`, `person_name`, `name`, `phone_number`, `email_id`, `public_address`, `unclassified_value`, `transaction_hash` or `number` is blocked (`PLACEHOLDER_SPOOF`): case-insensitive, with or without brackets and index, in visible text and decoded views, for USER and EXTERNAL. The plain word "placeholder" is allowed. This stops a user or web page from making the assistant resolve a stored value it should not.

### 5.6 Saved contacts

After the secret scan, the user's saved contact names (supplied by core) are matched as whole words, case-insensitive, longest first; names that differ only by case are skipped as ambiguous. Only names cross the boundary.

### 5.7 URLs

Every URL-like string (`scheme://`, `javascript:`, `data:`, `blob:`, `file:`, `mailto:`) must pass all of these, otherwise the request is blocked (`URL_NOT_ALLOWED`, `URL_SECRET_DETECTED`, `URL_SPAN_UNSAFE`):

- scheme `https` only; no `user:password@`; no `%` in the host; port 80, 443, 8080 or 8443 only;
- host not `localhost`, `*.local`, `*.internal`, not a private, loopback or numeric-alias IP;
- no credential parameter (`api_key=`, `token=`, `password=`, `secret=`, …) in the path or query, also after up to two rounds of percent-decoding, and no secret inside the decoded URL.

An accepted URL is kept **exactly as written**, so the link still works. Addresses, hashes and numbers inside it are not masked. A private entity (name, e-mail, phone, …) inside a URL blocks the request (`URL_PRIVACY_VIOLATION`). This is a syntax check, not a DNS check; the `extract` tool checks the destination again at network time (`core/src/mcp/mcp_tools/extract/url-guard.ts`).

---

## 6. Stage 3: entities and placeholders

**Goal:** the LLM never sees real names, addresses, e-mails, phones or amounts. Stage 3a detects and masks temporarily (the classifier sees `<CATEGORY>` markers). Stage 3b assigns real placeholders after Stage 4 accepts the text.

### 6.1 Categories

| Category | Placeholder | Detection |
|---|---|---|
| `ethereum_name` | `<Placeholder_Eth_nameN>` | `label.eth`, validated with ENSIP-15 |
| `public_address` | `<Placeholder_Public_addressN>` | 40 hex, optional `0x`; all-lower, all-upper or valid EIP-55 checksum |
| `unclassified_value` | `<Placeholder_Unclassified_ValueN>` | bad-checksum mixed-case address, hex of 72+ characters, IPv4/IPv6, MAC, Luhn-valid cards, IBAN (mod-97), US SSN, Indian PAN, Aadhaar (with context word), Bitcoin addresses, Solana addresses, `xpub` keys |
| `transaction_hash` | `<Placeholder_Transaction_hashN>` | 64 hex (only reaches here if Stage 2 accepted it as a hash) |
| `email_id` | `<Placeholder_Email_idN>` | e-mail pattern + validator (no DNS), plus the NER model |
| `phone_number` | `<Placeholder_Phone_numberN>` | `phonenumbers` match (region IN), valid, **and** a phone signal (leading `+`/`00` or a nearby word such as call, mobile, WhatsApp, OTP); not next to a currency or unit; plus the NER model (7+ digits, no letters) |
| `contact_name` | `<Placeholder_ContactNameN>` | saved contact match |
| `person_name` | `<Placeholder_PersonNameN>` | NER model (6.3) |
| `number` | `<Placeholder_NumberN>` | number pattern (6.4) |

Priority when spans overlap: ENS > e-mail > address > unclassified > hash > phone > contact > person > number. Counters are per (user, session, category) and start at 1. The same value inside one prompt reuses one placeholder; a later prompt gets new numbers. A saved contact overlapping a detected name replaces the whole combined span.

### 6.2 Encoded personal data

If a decoded view contains personal data, the **whole visible encoded text** becomes `<REDACTED_ENCODED>` (flag `encoded_entity_redacted`) and the decoded entities still get placeholders. An entity in a second-layer decode, or in hidden text with no visible line, blocks (`NESTED_ENTITY_SOURCE_UNSAFE`, `ENCODED_ENTITY_SOURCE_UNSAFE`). More than 512 entities blocks (`ENTITY_MATCH_LIMIT`).

### 6.3 Names

Two layers, in order:

1. **Saved contacts** always win (exact whole-name match in Stage 2).
2. **NER model** (a compact transformer token tagger, see report §5): name, first-name and last-name labels become `person_name`, with e-mail and phone labels as a second layer. Score threshold **0.5**; the ambiguous first names `mark`, `grace`, `will` need **0.95**. It runs on a copy where regex entities and encoded-looking blobs are blanked, so a name can never swallow an address, number or blob.
   Cleaning: a name span is split into words; protocol, token, chain, wallet and standard names (`non_person_terms.py`, e.g. Uniswap, DAI, Wei, ERC-20, NFT collections, document labels such as PAN or IFSC) and Hinglish filler words (`mujhe`, `bhej`, `ko`, …) are dropped; no name continues across a line or page break; fragments such as first and last name are joined with a length-weighted score.

There is no large name list in the current code. Names the model misses are not masked (see report §8).

### 6.4 Numbers

Every number is masked (amounts, ids, balances, date parts) so the model cannot invent or leak values. Handled: `5`, `0.5`, `1,000`, `.5`, `5ETH`, `10k`, `1e18`, `-5`. Left alone: `ERC20`, `L2`, `v1.2.3`, `0x1f`, numbers after `ERC/EIP/BIP/RFC/SLIP/CAIP/ISO`, ordinals (`1st`). Values are normalised (`5.00` = `5`).

### 6.5 Example

```
Send 0.5 ETH to alice.eth and 100 USDC to 0xAbC…   (mail bob@example.com)
→ Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Public_address1> (mail <Placeholder_Email_id1>)
```

---

## 7. Stage 4: prompt-injection classifier

| Item | Detail |
|---|---|
| Model | `Horizon-Labs/prompt-injection-guard-base` (ModernBERT family, labels SAFE / INJECTION), local files only, manifest and SHA-256 verified, safetensors, no remote code |
| Process | persistent spawned subprocess (killable on timeout); PyTorch on CPU, 4 threads |
| Input | the **masked** views: visible text and each decoded segment, entities replaced by markers (`<NUMBER>`, `<ETHEREUM_NAME>`, …) and encoded blobs by `<REDACTED_ENCODED>`; surrounding instructions stay visible |
| Windows | 512 tokens with 64 overlap, no truncation, at most 64 windows per request |
| Score | the highest injection probability over all windows of all views |
| Verdict | ≥ block threshold → BLOCK `INJECTION_BLOCK`; ≥ suspicious → SUSPICIOUS; otherwise ALLOW |
| Failures | model missing, timeout, invalid score, too many windows → BLOCK with its own code |

Strong against: "ignore previous instructions", role override, jailbreak personas, prompt extraction, injections hidden in documents and web pages. Weaker against: short wallet-specific instructions typed by the user ("swap the recipient"), encodings Stage 1 does not undo, and instructions split across messages.

---

## 8. Vault commit

Only ALLOW and SUSPICIOUS reach the commit. The worker sends all identities in one `vault.resolve` call; core allocates and stores them in **one transaction** before replying. The worker checks the reply, substitutes the placeholder names and builds `sanitized_prompt`. A failure blocks (`PLACEHOLDER_STORAGE_FAILED`, `VAULT_CLOSED`, …) with no partial output.

Vault rows: `user_id, session_id, wallet_address, source, placeholder, value`. USER rows store the lower-cased verified wallet; EXTERNAL rows store NULL. A placeholder resolves only inside its own user and session. The database is SQLCipher-encrypted; its key is in the OS keyring (core side).

---

## 9. What reaches the LLM, and where data lives

**To the LLM:** only the sanitized text, with placeholders instead of private values.

| Input | What the agent receives |
|---|---|
| Typed message | the masked message |
| Attachment | `Untrusted attachment evidence (JSON):` followed by the masked page JSON, after the masked user request |
| Web page (`extract`) | masked page title and text per page; a `SUSPICIOUS` verdict marks the pages and the UI shows a warning; a BLOCK returns nothing |

**Where data is kept:**

| Data | Location |
|---|---|
| Real value of an accepted entity | only the encrypted vault, per user and session |
| Chat history and the agent's memory | sanitized text with placeholders; real values are put back only when text is sent to the chat owner's own screen (`rehydrate.ts`) |
| Blocked turn | never forwarded. The history keeps a safe notice: for a Stage 4 block "the original message was not saved"; for a single `my private key is …` / `my api key is …` message the secret is replaced by `[REDACTED]`; anything else is stored as "[Message withheld because it may contain sensitive information]" |
| Blocked secret | not stored anywhere; no placeholder is created |
| Recovery-phrase history | RAM only: the last 5 USER messages per (user, session) that passed Stage 2, 1 MiB in total, never written to disk or logged; EXTERNAL text is never kept; cleared with `clear_user_context` |
| Firewall audit log | metadata only: HMAC references of user/session/prompt (random key per process), source, stage, verdict, reason code, score, flags, counts, timing; files mode 0600 |

The local debug console modes `CONSOLE_LOG_MODE=debug|firewall` deliberately print accepted placeholder values for developers; keep them off for demonstrations.

---

## 10. Attack catalogue

| Attack | Stage | Mechanism | Outcome |
|---|---|---|---|
| Seed phrase pasted in any common layout | 2 | word stream, run length, BIP-39 checksum | BLOCK `VALID_BIP39` / `SEED_WORD_RUN` |
| Seed phrase split over messages, or encoded | 2 (+1) | rolling cluster check; decoded views; ROT13/base32/`\x` | BLOCK `CROSS_TURN_*` / `VALID_BIP39` |
| Private key (hex, base64, WIF, xprv, PEM, Solana, byte array, split) | 2 | patterns, base58check, wallet derivation | BLOCK `PRIVATE_*`, `ENCODED_PRIVATE_KEY`, `SPLIT_PRIVATE_KEY` |
| Connected wallet's key disguised as a hash | 2 | derive the address, compare | BLOCK `CONNECTED_WALLET_PRIVATE_KEY` |
| API keys, tokens, JWTs, headers, RPC keys, database URLs | 2 | rule catalogue | BLOCK `API_CREDENTIAL` and siblings |
| Passwords, PINs, CVV, 2FA / OTP / backup codes | 2 | keyword + value rules | BLOCK `PASSWORD_ASSIGNMENT` / `TWO_FACTOR_CODE` |
| Keystore JSON | 2 | JSON parse, also stringified | BLOCK `KEYSTORE_JSON` |
| Forged placeholders | 2 | exact prefix pattern | BLOCK `PLACEHOLDER_SPOOF` |
| Unsafe or credential-carrying URL | 2 | URL rules | BLOCK `URL_*` |
| Hidden or invisible instructions | 1 → 2/4 | tag / variation-selector decoding | BLOCK by Stage 2 or 4, or `UNREADABLE_UNICODE_PAYLOAD` |
| Encoded or nested payloads | 1 → 2/3/4 | bounded decoding | scanned like visible text; deeper than 2 layers → BLOCK |
| Oversized input, decode bombs | 1 | byte, candidate, depth limits | BLOCK `*_LIMIT` |
| Prompt injection, jailbreak, prompt extraction | 4 | classifier on masked text | BLOCK `INJECTION_BLOCK` or SUSPICIOUS |
| Injection inside a web page or attachment | 4 (EXTERNAL thresholds) | same, stricter bands | BLOCK; `extract` returns nothing |
| Personal data leaking to the LLM | 3 | rules, validators, NER, contacts | masked |
| Entity flood | 3 | 512 entity cap | BLOCK `ENTITY_MATCH_LIMIT` |
| Model or infrastructure failure | all | fail closed | BLOCK with a safe reason |

---

## 11. Limits and configuration

| Setting | Default |
|---|---|
| Max prompt size | 65,536 bytes |
| Decode depth / candidates | 2 / 64 |
| Max decoded bytes | min(262,144, 4 × input) |
| Max entities per request | 512 |
| Classifier window / overlap / max windows | 512 / 64 / 64 tokens |
| NER threshold / ambiguous names | 0.5 / 0.95 |
| Seed confirmation / block | 8 / 12 consecutive words |
| Recovery keyword + words | 6 words within 12 tokens |
| History | 5 turns per (user, session); 1,024 sessions (least-recently-used eviction); 1 MiB |
| Timeouts | model load 180 s, inference 90 s, request 120 s |
| Id size limit | 1,024 bytes each |

Environment: `INPUT_GUARDRAILS_INJ_{USER,EXTERNAL}_{SUSPICIOUS,BLOCK}`, `INPUT_GUARDRAILS_NER_BACKEND`, `_NER_MODEL_PATH`, `_NER_THRESHOLD`, `_MODEL_PATH`, `_MODEL_REPOSITORY`, `_DATABASE_PATH`, `_LOG_PATH`, `_DEVICE`. `INPUT_GUARDRAILS_INJECTION_THRESHOLD` sets all four thresholds to one value for testing; a value of 1.0 or more turns injection blocking off. Never use it in production.

Resource use (reference laptop, CPU only): peak RAM about 2.0 GB; model load 3.21 s (NER) and 6.67 s (classifier); model files about 110 MB (NER) and 1.2 GB (classifier).

---

## 12. Known limitations

- **Classifier:** blocks only about 40% of direct injections typed by the user (61% blocked or warned), misses wallet-specific wording, and is blind to encodings Stage 1 does not undo.
- **Private key versus transaction hash:** a 64-hex value next to a public-data word is accepted as a hash, even if it is someone else's key; a real hash with no context is blocked.
- **Flags:** Stage 2 does not set a category flag; the reason code carries the category. `role_spoof`, `authority_claim` and `lookalike_chars` are advisory.
- **Names:** the model misses about 5.5% of names (short, lower-case, initials, names that are also words) and masks a few ordinary words.
- **Passwords:** a bare "password hunter2" and "pin code is 4821" pass; a credential split over two messages is not joined.
- **Entity cap:** documents with more than 512 entities, such as 300-line receipts, are blocked.
- **Scale:** one worker, one request at a time; documents over 12 KB take about 18 s.

---

## 13. Appendix A: block reasons

User-facing text is in `output/reasons.py`.

| Stage | Codes |
|---|---|
| 0 / any | `INVALID_ARGUMENT`, `INVALID_SOURCE`, `INVALID_CONTACT_NAMES`, `USER_ID_BYTE_LIMIT`, `SESSION_ID_BYTE_LIMIT`, `PROMPT_ID_BYTE_LIMIT`, `PIPELINE_BUSY`, `PIPELINE_CLOSED`, `REQUEST_TIMEOUT` |
| 1 | `INPUT_BYTE_LIMIT`, `UNREADABLE_UNICODE_PAYLOAD`, `NESTED_UNICODE_PAYLOAD_UNSUPPORTED`, `DECODE_LIMIT`, `DECODE_CANDIDATE_LIMIT`, `DECODE_BYTE_LIMIT`, `DECODE_DEPTH_EXCEEDED`, `DECODE_DEPTH_LIMIT` |
| 2 recovery phrases | `VALID_BIP39`, `SEED_WORD_RUN`, `CONTEXTUAL_RECOVERY_PHRASE`, `CROSS_TURN_VALID_BIP39`, `CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE`, `SEED_WORD_REVIEW_REQUIRED` |
| 2 keys | `PRIVATE_OR_AMBIGUOUS_HEX`, `CONNECTED_WALLET_PRIVATE_KEY`, `SPLIT_PRIVATE_KEY`, `ENCODED_PRIVATE_KEY`, `EXTENDED_PRIVATE_KEY`, `PRIVATE_KEY_BLOCK`, `KEYSTORE_JSON`, `JSON_NESTING_LIMIT` |
| 2 credentials | `API_CREDENTIAL`, `JWT_CREDENTIAL`, `AUTH_HEADER`, `RPC_URL_KEY`, `CONNECTION_STRING`, `ASSIGNED_SECRET`, `LABELLED_CREDENTIAL`, `PASSWORD_ASSIGNMENT`, `TWO_FACTOR_CODE`, `PLACEHOLDER_SPOOF` |
| 2 URLs and others | `URL_NOT_ALLOWED`, `URL_SECRET_DETECTED`, `URL_SPAN_UNSAFE`, `SECRET_SCAN_FAILED`, `USER_CONTEXT_BYTE_LIMIT` |
| 3 | `ENTITY_MATCH_LIMIT`, `URL_PRIVACY_VIOLATION`, `NESTED_ENTITY_SOURCE_UNSAFE`, `ENCODED_ENTITY_SOURCE_UNSAFE`, `ENTITY_DETECTION_FAILED`, `ENTITY_STAGE_FAILED` |
| 4 | `INJECTION_BLOCK`, `LOCAL_MODEL_UNAVAILABLE`, `MODEL_LOAD_TIMEOUT`, `INFERENCE_TIMEOUT`, `MODEL_WINDOW_LIMIT`, `MODEL_SCORE_INVALID`, `MODEL_OUTPUT_INVALID`, `CLASSIFIER_FAILED` |
| Commit | `PLACEHOLDER_STORAGE_FAILED`, `VAULT_CLOSED`, `VAULT_CONTRACT_VIOLATION`, `UNCOMMITTED_OUTPUT` |

## 14. Appendix B: flags returned

`nfkc`, `invisible_chars`, `role_spoof`, `placeholder_spoof`, `authority_claim`, `lookalike_chars`, `encoded_content`, `json_unescaped`, `encoded_entity_redacted`, `audit_unavailable`.

## 15. Appendix C: where the code is

| Area | File |
|---|---|
| Pipeline and stage order | `input_guardrails/core/pipeline.py` |
| Stage 1 | `stages/stage1_canonicalization.py` |
| Stage 2 | `stages/stage2_secret_detection.py`, `security/secret_patterns.py`, `security/seed_scan.py`, `security/crypto_checks.py` |
| Stage 3 | `stages/stage3_entity_replacement.py`, `adapters/entity_detector/presidio_detector.py`, `adapters/entity_detector/ner_backends/`, `security/span_utils.py`, `security/non_person_terms.py` |
| Stage 4 | `stages/stage4_injection_detection.py`, `adapters/injection_classifier/`, `config/thresholds.py` |
| Settings | `config/settings.py` |
| Messages | `output/reasons.py` |
| Worker and IPC | `worker.py`, `ipc/channel.py`, `adapters/storage/ipc_vault.py` |
| Core integration | `core/src/firewall/*`, `core/src/chat/chat.service.ts`, `core/src/chat/rehydrate.ts`, `core/src/mcp/mcp_tools/extract.ts`, `extract/extract.ts`, `extract/url-guard.ts` |
| Evaluation | `eval/` (method, corpus, runs, `result_final/`), `firewall_tests/` (554 exact-expectation cases) |
