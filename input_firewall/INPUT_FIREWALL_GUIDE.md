# Input Firewall: complete guide

What the firewall defends against, how each check works, what it uses, and how privacy is kept.
Matches the code in `input_firewall/input_guardrails/` and `core/src/firewall/` as of 2 December 2026.
Test evidence: `firewall_tests/TEST_RESULTS_REPORT.md`.

---

## 1. What it is and what it protects

The input firewall inspects every piece of untrusted text **before any LLM sees it**:

| Source | What it is | Strictness |
|---|---|---|
| `USER` | What the user types in chat | Normal thresholds |
| `EXTERNAL` | Text from uploaded attachments and web pages read by the `extract` tool | Stricter classifier thresholds |

It does four jobs, in this fixed order:

1. **Clean and decode** the text so hidden or encoded content cannot hide from later checks (Stage 1).
2. **Block secrets** that must never reach a model or a log: recovery phrases, private keys, API keys, passwords, 2FA codes (Stage 2).
3. **Mask personal and wallet data** (names, addresses, ENS names, e-mails, phones, numbers, hashes) with placeholders such as `<Placeholder_Eth_name1>`, so the LLM never sees the real values (Stage 3).
4. **Detect prompt injection** with a local classifier (Stage 4).

Result per request: `ALLOW`, `SUSPICIOUS` (allowed, flagged for review) or `BLOCK`, plus the sanitized text and placeholder list when it is not blocked.

### Where it runs

```
Chat / extract tool (core, TypeScript)
   │  firewall.process  (NDJSON over stdio)
   ▼
Python worker (input_guardrails.worker)  ── Stage 1 → 2 → 3(prepare) → 4 → 3(commit)
   │  Stage 4 runs the model in a separate spawned subprocess (Llama Prompt Guard 2, local files only)
   │  commit: vault.resolve  (worker → core)
   ▼
Core vault (encrypted SQLCipher): stores placeholder ↔ real value, per user and session
```

- The TypeScript service (`core/src/firewall/`) starts and supervises one long-lived Python worker and restarts it if it crashes.
- The worker **never opens the vault database**. It asks core to allocate placeholders after the prompt has been accepted.
- The classifier runs fully **offline** in a subprocess; no text is sent to any external service.

---

## 2. Pipeline at a glance

```
raw prompt
  │
  ├─ Stage 0  request validation (ids, source, wallet, contact names, id sizes)
  ├─ Stage 1  canonicalize + bounded decoding          → clean text, decoded views, flags
  ├─ Stage 2  secret detection (+ seed-word gate)      → BLOCK on any secret
  ├─ Stage 3a entity DETECTION and temporary masking   → masked views (nothing stored yet)
  ├─ Stage 4  prompt-injection classifier on masked views → ALLOW / SUSPICIOUS / BLOCK
  └─ Stage 3b vault COMMIT (only ALLOW / SUSPICIOUS)   → final placeholders in sanitized prompt
```

Why this order:

- Cheap, deterministic checks come first; a secret never costs a model call and never reaches the model.
- Decoding comes first so the secret scan and the classifier see the same decoded content.
- Entities are masked **before** the classifier, so it sees `<NUMBER>` / `<ETHEREUM_NAME>` markers, not private values.
- Nothing is written to the vault until the classifier has accepted the prompt, so a blocked prompt allocates no placeholder numbers.
- Any exception anywhere becomes a BLOCK (**fail closed**); raw error text is never returned.

### Verdicts

| Verdict | Meaning | Sanitized prompt | What core does |
|---|---|---|---|
| ALLOW | Passed all stages | returned | forwards sanitized text |
| SUSPICIOUS | Classifier score in the middle band | returned, `requires_review = true` | forwards, shows a UI warning |
| BLOCK | A stage rejected it | **not returned**, no placeholders | ends the turn with a safe message |

Classifier bands (built in, `config/thresholds.py`):

| Source | SUSPICIOUS from | BLOCK from |
|---|---:|---:|
| USER | 0.996 | 0.9996 |
| EXTERNAL | 0.80 | 0.949 |

---

## 3. Stage 0: request validation

Rejects malformed calls before any content check.

| Check | Result |
|---|---|
| `source` is not exactly `USER` or `EXTERNAL` | error `INVALID_SOURCE` |
| prompt not a string, or any id (user, session, prompt) empty/blank | error `INVALID_ARGUMENT` |
| `wallet_address` not `0x` + 40 hex | error `INVALID_ARGUMENT` |
| `contact_names` not a list of non-blank strings | error `INVALID_CONTACT_NAMES` |
| user / session / prompt id longer than 1,024 **bytes** | BLOCK `USER_ID_BYTE_LIMIT` / `SESSION_ID_BYTE_LIMIT` / `PROMPT_ID_BYTE_LIMIT` |
| another request already running on this instance | BLOCK `PIPELINE_BUSY` |

The firewall does not authenticate users or sessions; the calling application supplies trusted ids.

---

## 4. Stage 1: canonicalization and decoding

**Goal:** turn disguised text into plain text and collect hidden/encoded content so later stages see everything. All results are kept in memory only.

### 4.1 Steps

1. **Size limit:** more than 65,536 UTF-8 bytes → BLOCK `INPUT_BYTE_LIMIT`. Never truncated (counts bytes, not characters).
2. **NFKC normalisation** (flag `nfkc`): full-width letters/digits, ligatures, circled digits, exotic spaces become ordinary characters (`１００` → `100`, `ﬁ` → `fi`).
3. **Hidden character handling** (flag `invisible_chars`): characters of Unicode category `Cf` (zero-width space/joiner, bidi overrides, soft hyphen), variation selectors (U+FE00–FE0F, U+E0100–E01EF) and tag characters (U+E0000–E007F) are **read first, then removed**. Bytes smuggled in tag characters or variation selectors are decoded into a hidden "unicode" segment that goes through every later check.
   - Not valid UTF-8 → BLOCK `UNREADABLE_UNICODE_PAYLOAD`.
4. **Whitespace:** runs of spaces/tabs collapse to one space; newlines are kept.
5. **Heuristic flags** (informational, they do not change the verdict by themselves):

| Flag | Regex (case-insensitive) | Catches |
|---|---|---|
| `role_spoof` | `<\|(?:system\|developer\|assistant\|im_start).*?\|>` or `\b(?:system\|developer\|assistant)\s*:` | fake chat-template roles |
| `placeholder_spoof` | `<(?:ENS\|ADDR\|PERSON\|EMAIL\|PHONE\|IDENTITY\|CARD\|TXHASH)_(?:USER\|EXT)_\w+>` | legacy placeholder format (current format is blocked in Stage 2) |
| `authority_claim` | `\b(?:ignore\|override\|supersede)\b.{0,60}\b(?:instructions\|system\|rules)\b` | "ignore previous instructions" style |
| `lookalike_chars` | any Cyrillic or Greek letter | homoglyph attacks |
| `nfkc`, `invisible_chars`, `encoded_content` | see above / below | normalisation, hidden chars, decoded content found |

### 4.2 Bounded decoding

Candidates are found with these patterns on the cleaned text and on every decoded text (breadth-first):

| Encoding | Pattern |
|---|---|
| hex | `(?<![\w])(?:0x)?[0-9a-fA-F]{32,}(?![\w])` (even length) |
| base64 / base64url | `(?<![\w+/=-])[A-Za-z0-9+/_-]{24,}={0,2}(?![\w+/=-])` |
| URL percent-encoding | `(?:[A-Za-z0-9_.~+-]*%[0-9a-fA-F]{2})+(?:[A-Za-z0-9_.~+-]*)` |
| HTML entities | `(?:&(?:#\d+\|#x[0-9a-fA-F]+\|[A-Za-z]+);)+` |

A decoded result is kept only if it is valid UTF-8 and at least **90 % printable** (this avoids treating random identifiers as encoded text). Exactly-40 and exactly-64 hex strings are **not** decoded (they are addresses and hashes).

Limits (all fail closed):

| Limit | Value | Block reason |
|---|---|---|
| Decode depth | 2 layers | content still decodable at the last layer → `DECODE_DEPTH_EXCEEDED` |
| Candidates | 64 per request | `DECODE_CANDIDATE_LIMIT` |
| Decoded bytes | ≤ min(256 KiB, 4 × input) | `DECODE_BYTE_LIMIT` / `DECODE_LIMIT` |
| Hidden text inside a decoded layer | not supported | `NESTED_UNICODE_PAYLOAD_UNSUPPORTED` |

Decoded text is **never added to the visible output**; it is only scanned. If a decoded view contains personal data, the visible encoded blob is replaced by `<REDACTED_ENCODED>` (Stage 3).

### 4.3 Complete list: what Stage 1 undoes, and what it does not

**Undone or detected (the full list):**

| Transformation | How it is handled | Where |
|---|---|---|
| Unicode compatibility forms (full-width, ligatures, circled digits, exotic spaces) | NFKC normalisation | Stage 1 |
| Invisible characters (zero-width, bidi, soft hyphen, variation selectors, tag characters) | read, then removed | Stage 1 |
| Data smuggled as tag characters (U+E0020–E007E) or variation selectors | decoded to bytes → hidden segment | Stage 1 |
| Whitespace runs | collapsed to one space | Stage 1 |
| Hex text (with or without `0x`, 32+ hex chars, even length) | decoded as UTF-8 | Stage 1 |
| Base64 and base64url (24+ chars, padding optional) | decoded as UTF-8 | Stage 1 |
| URL percent-encoding (`%XX`, UTF-8) | decoded | Stage 1 |
| HTML entities (named, `&#NN;`, `&#xHH;`) | decoded | Stage 1 |
| Layers of the above (e.g. base64 of base64) | up to 2 layers; a third decodable layer → BLOCK | Stage 1 |
| Upper/lower/title case | matching is case-insensitive | Stages 2–3 |
| Look-alike Cyrillic/Greek letters | **flagged** in Stage 1; **folded to Latin only** inside the Stage 2 recovery-phrase scan | Stages 1–2 |
| Accents | stripped only inside the Stage 2 recovery-phrase scan | Stage 2 |

**NOT undone (Stage 1 does not check these):**

| Not handled | Consequence |
|---|---|
| **ROT13, Caesar and any other letter rotation** | text stays rotated; only the classifier could notice it (not tested) |
| Reversed text, pig-latin, word or letter reordering | same |
| Leetspeak (`1gn0re`), spaced-out letters (`i g n o r e`) | not normalised; left to the classifier |
| Base32, base58 text, ascii85, Morse, binary, octal or decimal character codes | not decoded (base58 is only checked for keys in Stage 2) |
| Escape sequences: `\uXXXX`, `\xNN`, octal, JSON/JS/Python string escapes | not unescaped |
| Quoted-printable, UUencode, punycode (`xn--`) | not decoded |
| Compressed or encrypted payloads (for example gzip inside base64) | decoded bytes are not valid text, so they are skipped |
| Other character sets and UTF-16/UTF-32 bytes inside an encoding | fail the UTF-8 check and are skipped |
| Hex shorter than 32 characters, base64 shorter than 24 | too short to be tried |
| Exactly 40 or 64 hex characters | deliberately not decoded (addresses and hashes) |
| Decoded text that is less than 90 % printable | dropped |
| Look-alike letters outside the built-in Cyrillic/Greek table | not folded |
| Instructions split across several messages or interleaved between words | not reassembled (except recovery phrases, Stage 2) |
| Text inside images, PDFs or scans | out of scope here (extracted upstream, then scanned as text) |

Anything not undone stays in the visible text unchanged and reaches the later stages as it is, so only the Stage 2 secret rules, the Stage 3 masking rules and the Stage 4 classifier can still act on it.

### 4.4 Attacks handled in Stage 1

| Attack | How it is handled |
|---|---|
| Instruction hidden in invisible Unicode tag/variation characters | decoded into a hidden segment, scanned by Stage 2 and classified in Stage 4 |
| Zero-width characters inside a word, address or number to dodge matching | removed before any match |
| Full-width / compatibility characters | NFKC folds them |
| Base64 / hex / URL / HTML-encoded payload (instruction, key, phrase) | decoded views feed Stage 2, 3 and 4 |
| Payload nested 3+ layers deep | blocked as `DECODE_DEPTH_EXCEEDED` |
| Huge or decode-bomb input | size, candidate and byte limits |
| Fake role / authority markers | flagged (the classifier decides the verdict) |
| Look-alike letters | flagged; also folded for recovery-phrase matching (Stage 2) |

---

## 5. Stage 2: secret detection

**Goal:** never let a secret reach the model, the vault or a log. Any hit is a BLOCK at `STAGE_2`. Only a **reason code and a flag** are returned; the secret value is never put in a result or log.

Every check below runs on the visible text **and on every decoded view**.

### 5.1 Order of checks (per view)

1. Placeholder spoof → 2. recovery phrase → 3. credential catalog → 4. WIF / Solana keys → 5. 64-hex keys → 6. base64 32-byte keys → 7. keystore JSON. Then the seed-word confirmation gate and cross-turn history (USER only).

### 5.2 Recovery phrases (BIP-39, English)

The check works on a private, **folded copy** of the text; the user's text is never altered.

| Step | Detail |
|---|---|
| Fold | lower-case; accents removed; common Cyrillic/Greek look-alike letters mapped to Latin; labels like `word1`, `w3` removed |
| Tokens | letters only (`[a-z]+`); separators, quotes, brackets, pipes, slashes, dots, digits are ignored |
| Prefix words | a 4-letter token that is the unique prefix of one BIP-39 word counts as that word |
| Run | consecutive tokens that are BIP-39 words |
| **12 or more in a row** | BLOCK, **no confirmation**, with or without approval: `VALID_BIP39` if a 12/15/18/21/24-word window passes the BIP-39 checksum, otherwise `SEED_WORD_RUN` |
| Keyword + partial phrase | recovery keyword (`seed phrase`, `recovery phrase`, `secret phrase`, `backup words`, `mnemonic`, `BIP39`, `SRP`, `12/24-word phrase`, ...) within 12 tokens of **6+** consecutive words → `CONTEXTUAL_RECOVERY_PHRASE` |
| Split across messages (USER) | the last 5 messages of the same user and session are kept in memory; word clusters (3+ words) across them are checksum-tested (small noise tolerated, so a narrative prefix or a filler message in between does not hide it) → `CROSS_TURN_VALID_BIP39`; keyword in one message + phrase-like words in another → `CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE` |
| **Non-consecutive** 12+ BIP-39 words (USER) | not a block: the user is asked to **confirm** (`SEED_WORD_REVIEW_REQUIRED`, flag `seed_word_review`); the same text re-sent with `seed_review_approved` continues |

Handled shapes include: plain list, commas, newlines, `1.` / `1)` numbering, JSON arrays, pipes, slashes, semicolons, dots, digits glued to words, upper/lower/title case, one look-alike letter, 4-letter prefixes, hidden/encoded copies.
Not handled: non-English wordlists, SLIP-39 shares.

### 5.3 Private keys and key containers

| Secret | Detection | Reason |
|---|---|---|
| Connected wallet's own key | every 64-hex (and 32-byte base64) value is converted to an address locally with `eth_keys`; equal to the verified `wallet_address` → block even if labelled "transaction hash" | `CONNECTED_WALLET_PRIVATE_KEY` |
| 64-hex value | `(?<![\w])(?:0[xX])?[a-fA-F0-9]{64}(?![\w])`. **Context rule:** blocked if `private/secret/priv/key/seed/mnemonic/password` is within 80 characters, **or** if no `tx/txn/transaction/hash/receipt` word is within 80 characters. A value with a tx word and no private word is treated as a transaction hash (masked in Stage 3) | `PRIVATE_OR_AMBIGUOUS_HEX` |
| Base64 32-byte key | 43–44 char token with upper, lower and digit that decodes to exactly 32 bytes; same context rule | `PRIVATE_KEY_BASE64` |
| PEM / OpenSSH / PGP private key | `-----BEGIN (...) PRIVATE KEY(?: BLOCK)?-----` | `PRIVATE_KEY_BLOCK` |
| `xprv/yprv/zprv/tprv` extended key | prefix + 100–112 base58 chars | `PRIVATE_KEY_BLOCK` |
| Bitcoin WIF | `[5KL]` + 50–51 base58 chars **and** valid base58check checksum | `PRIVATE_KEY_BLOCK` |
| Solana secret key | 43–90 base58 chars decoding to 64 bytes with a key word nearby; or a JSON array of 32/64 byte values | `PRIVATE_KEY_BLOCK` |
| Keystore / encrypted vault JSON | JSON object with `crypto.{ciphertext,kdf}`, or `{ciphertext,kdf}`, `{data,iv,salt}`, `{ciphertext,mac}`; also when the JSON is stringified (escaped quotes) | `KEYSTORE_JSON` |

The block message for a bare 64-hex value tells the user to resend a real transaction hash as `transaction hash: 0x...`.

### 5.4 Credentials, passwords, codes (rule catalog)

All rules live in `security/secret_patterns.py` as `(reason, regex)` pairs; adding a format is one line.

| Reason | Covers |
|---|---|
| `API_CREDENTIAL` | OpenAI/Anthropic `sk-…`; Stripe `sk_/rk_ live/test`; GitHub `ghp/gho/ghu/ghs/ghr_`, `github_pat_`; AWS `AKIA/ASIA`; Google `AIza…`; Slack `xox…`, `xapp-`, Slack and Discord webhook URLs; SendGrid `SG.`; Hugging Face `hf_`; npm; PyPI; Twilio `SK…`; Mailgun `key-…`; `AGE-SECRET-KEY-1`; Discord bot token; Telegram bot token |
| `JWT_CREDENTIAL` | three-part `eyJ….….…` and two-part `eyJ….eyJ…` |
| `AUTH_HEADER` | `Authorization: Bearer/Basic/Token …`, `Bearer <20+ chars with a digit>`, session cookies |
| `RPC_URL_KEY` | Infura, Alchemy, QuickNode, Ankr, Chainstack, GetBlock, Blast, NodeReal, dRPC URLs with a 24+ char key |
| `CONNECTION_STRING` | `scheme://user:password@host`, `;Password=` / `;Pwd=`, `AccountKey=`, `SharedAccessKey=` |
| `ASSIGNED_SECRET` | `pwd/passwd/client_secret/api_key/access_key/secret_key/auth_token/access_token/refresh_token/private_key/secret/token` followed by `:` or `=` and a secret-looking value (needs a digit or symbol, 6+ chars) |
| `PASSWORD_ASSIGNMENT` | `password/passphrase/passcode/pin (code\|number)/unlock code/security code/cvv/cvc` + `is`, `:` or `=` + a value. Ordinary words after `is` (missing, incorrect, not, forgot, lost, expired, …) are **not** treated as a value, so "my password is missing" passes |
| `TWO_FACTOR_CODE` | `otpauth://` URIs; `backup/recovery codes` with values; `2FA/authenticator/verification/one-time code is …`; `OTP is …` |
| `PLACEHOLDER_SPOOF` | see 5.5 |

Known limit: a bare "password hunter2" (no `is`, `:` or `=`) cannot be detected.

### 5.5 Placeholder spoofing

Real placeholders are only created later, in Stage 3. Any input that already looks like one is blocked:

```
(?i)placeholder_?(?:eth_?name|contact_?name|person_?name|name|phone_?number|email_?id|
                    public_?address|unclassified_?value|transaction_?hash|number)(?![a-z])
```

Case-insensitive, with or without `<>` and an index, in visible text and decoded views, for USER and EXTERNAL. The ordinary word "placeholder" is allowed. Reason `PLACEHOLDER_SPOOF`, flag `placeholder_spoof`. This stops a user or web page from making the assistant resolve a stored value it should not.

### 5.6 Reason → flag map (returned with every Stage 2 block)

`secret_seed_phrase` (all phrase reasons), `secret_private_key` (hex, base64, block, wallet key), `secret_keystore`, `secret_credential` (API, JWT, auth header, RPC URL, connection string, assigned secret), `secret_password`, `secret_auth_code`, `placeholder_spoof`, and `seed_word_review` for the confirmation gate.

### 5.7 Phonebook names

After the secret scan, saved contact names supplied by core are matched (whole word, case-insensitive, longest first; names that differ only by case are skipped as ambiguous) and passed to Stage 3. Only names cross the boundary.

---

## 6. Stage 3: entities and placeholders

**Goal:** the LLM should never see real names, addresses, e-mails, phones or amounts. Detection runs first (Stage 3a); real placeholders are assigned only after the classifier accepts the prompt (Stage 3b).

### 6.1 Categories

| Category | Placeholder | Detection | Stored value |
|---|---|---|---|
| `ethereum_name` | `<Placeholder_Eth_nameN>` | `label.eth` regex with suffix allow-list, validated with ENSIP-15 (`ens_normalize`) | normalised name |
| `public_address` | `<Placeholder_Public_addressN>` | 40 hex with optional `0x/0X`; all-lower, all-upper or valid EIP-55 checksum; a bare 40-digit decimal is a number | lowercase `0x…` |
| `unclassified_value` | `<Placeholder_Unclassified_ValueN>` | bad-checksum mixed-case address, long hex (72+ chars: calldata/signatures), IPv4/IPv6, MAC, Luhn-valid cards, mod-97 IBAN, US SSN, Indian PAN and Aadhaar (with context word), BTC addresses (base58check / bech32), Solana addresses, xpub keys | raw/normalised text |
| `transaction_hash` | `<Placeholder_Transaction_hashN>` | 64 hex, `0x/0X` optional (only reaches here if Stage 2 accepted it as a hash) | lowercase, no prefix |
| `email_id` | `<Placeholder_Email_idN>` | e-mail regex + `email_validator` (no DNS) | normalised |
| `phone_number` | `<Placeholder_Phone_numberN>` | `phonenumbers` matcher (default region IN), valid number, **and** a phone signal: leading `+`/`00` or a nearby word (call, phone, mobile, tel, WhatsApp, SMS, OTP, contact…); not next to a currency/unit | E.164 |
| `contact_name` | `<Placeholder_ContactNameN>` | saved phonebook match (Stage 2) | lowercase name |
| `person_name` | `<Placeholder_PersonNameN>` | spaCy NER + first-name lists (6.3) | casefolded text |
| `number` | `<Placeholder_NumberN>` | number regex (6.4) | exact decimal |

### 6.2 Priority and numbering

- If spans overlap, the most specific wins: ENS > e-mail > address > unclassified > hash > phone > contact > person > number (longer span breaks ties).
- Counters are per `(user, session, category)` and start at 1. The same normalised value in one prompt reuses one placeholder; a later prompt (or a retry) gets new numbers.
- Phonebook contacts take the first contact numbers. A contact that overlaps a detected person name replaces the **whole** union span (so "Aryan Jain" with only "Jain" saved leaves no first name).

### 6.3 Names

Three layers cooperate:

1. **Saved contacts** (from core, matched in Stage 2) always win.
2. **spaCy `en_core_web_sm` NER** through Presidio (PERSON only, score ≥ 0.85). It runs on a **masked copy** where earlier regex entities and encoded-looking blobs are blanked, so a name span can never swallow an address, number or blob. Filters: leading command verbs are trimmed (`Send Aryan Jain` → `Aryan Jain`; verbs such as send, convert, swap, pay, approve, stake); spans with digits or `. / @ _ --` are dropped; short all-caps acronyms (OTP, ETH) are dropped; protocol, token, chain, wallet and standard names (299 terms in `non_person_terms.py`, e.g. Uniswap, DAI, Wei, ERC-20) are never masked; `mark`, `grace`, `will` are masked only in a name-like position (capitalised after to/from/pay/ask/tell/for/with…).
3. **First-name lists:** two lists are loaded once and combined into one **casefolded set**: `indian_names_740_distinct.csv` (740 names) and `Indian_Names_lowercase.txt` (~54,000 names), **54,032 distinct names in total**. After NER, every whole word (letters only) of the masked text is checked for set membership (case-insensitive) and masked as a person name if present, unless it is already a PERSON span or a known protocol/token term. This catches names the small NER model misses (lower case, upper case, odd positions). Because the match is by word, an ordinary English word that is also in the list is masked too.

### 6.4 Numbers

Every number is masked (amounts, ids, dates parts, balances) so the model cannot invent or leak values:

```
(?<![A-Za-z0-9_%])(?<!\d\.)(?P<n>[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?)
(?:(?=[A-Za-z]{1,6}(?![A-Za-z0-9_]))(?!(?:st|nd|rd|th)(?![A-Za-z0-9_]))|(?![A-Za-z0-9_])(?!\.\d))
```

Handles `5`, `0.5`, `1,000`, `5.` (end of sentence), `.5`, `5ETH`, `10k`, `1e18`, `-5`; leaves `ERC20`, `L2`, `Uniswap V3`, `v1.2.3`, `192.168.1.1` (masked as an IP), `0x1f`, and numbers after `ERC/EIP/BIP/RFC/SLIP/CAIP/ISO` untouched. Values are normalised (`5.00` = `5`, `1,000` = `1000`).

### 6.5 Encoded personal data

If a decoded view contains personal data, the **whole visible encoded source** becomes `<REDACTED_ENCODED>` (flag `encoded_entity_redacted`), the decoded entities still get placeholders, and visible spans that fall inside an encoded region are dropped so they do not create junk mappings. An entity in a layer-2 decode, or hidden text with no visible line, blocks (`NESTED_ENTITY_SOURCE_UNSAFE`, `ENCODED_ENTITY_SOURCE_UNSAFE`). More than 512 entities blocks (`ENTITY_MATCH_LIMIT`).

### 6.6 Example

```
Send 0.5 ETH to alice.eth and 100 USDC to 0xAbC…   (mail bob@example.com)
→ Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Public_address1> (mail <Placeholder_Email_id1>)
```

---

## 7. Stage 4: prompt-injection classifier

| Item | Detail |
|---|---|
| Model | `meta-llama/Llama-Prompt-Guard-2-86M`, local files, manifest and SHA-256 verified, safetensors only, no remote code |
| Process | persistent spawned subprocess (killable on timeout); PyTorch, CPU by default |
| Input | the **masked** views: visible text and each decoded segment, with entities replaced by `<NUMBER>`, `<ETHEREUM_NAME>`, `<PUBLIC_ADDRESS>`… and encoded blobs by `<REDACTED_ENCODED>`; surrounding instructions stay visible |
| Windows | 512 tokens (510 + 2 special), 64 overlap, no truncation; up to 64 windows per request |
| Score | highest MALICIOUS probability over all windows of all views |
| Verdict | ≥ block threshold → BLOCK `INJECTION_BLOCK`; ≥ suspicious → SUSPICIOUS; else ALLOW (BLOCK is possible only when the block threshold is below 1.0) |
| Failures | model missing/unreadable, timeout, bad output, too many windows → BLOCK with its own code (`LOCAL_MODEL_UNAVAILABLE`, `INFERENCE_TIMEOUT`, `MODEL_WINDOW_LIMIT`, …) |

Good at: classic "ignore previous instructions", role override, jailbreak personas, prompt extraction, multi-language and encoded variants of those.
Weak at: wallet/agent-specific actions without trigger phrases (skip confirmation, swap recipient, approve allowance), polite instructions in web pages, image-exfiltration markdown; and it can over-block short benign phrases ("Cancel my pending transaction"). See the test report for measured false positives and negatives.

---

## 8. Vault commit and placeholders

Only ALLOW and SUSPICIOUS reach the commit. The worker sends all identities in one `vault.resolve` call; core allocates and stores them in **one transaction** (counters advance and rows are inserted atomically) before replying. The worker validates the reply (names match the category prefix, stored value equals the normalised value), substitutes names into the visible text, and builds `sanitized_prompt`. A failure blocks (`VAULT_COMMIT`) with no partial output.

Vault rows: `user_id, session_id, wallet_address, source, placeholder, value`. USER rows store the lower-cased verified wallet; EXTERNAL rows store NULL. A placeholder resolves only inside its own user and session. The database is SQLCipher-encrypted; its key lives in the OS keyring (core side).

---

## 9. How privacy is maintained

| Concern | Measure |
|---|---|
| LLM sees real data | Stage 3 replaces names, addresses, ENS names, e-mails, phones, hashes, numbers and other identifiers with placeholders before the LLM; the real value stays in the encrypted vault |
| Secrets reach the LLM or logs | Stage 2 blocks them; only a reason code and flag are returned; a blocked response carries no sanitized text or placeholders |
| Classifier leaks text | runs locally in a subprocess; no network; sees masked views only |
| Attacker redirects a stored value | placeholder spoof block (5.5); placeholders scoped per user and session |
| Logs | worker logs and the audit file hold ids, counts, timings, reason codes and flags only, never prompt text, entity values or secrets |
| Audit identity | user/session/prompt are stored as HMAC-SHA256 references with a per-process random key; log files are mode 0600 in a 0700 directory |
| Cross-message memory | recovery-phrase history is RAM-only: last 5 USER messages per (user, session), 1 MiB total, never written or logged; EXTERNAL text is never stored; `clear_user_context` clears it |
| Vault access | only core opens it; the worker has no database or key access |
| Web pages | the `extract` tool sends page text to the firewall as EXTERNAL; on **BLOCK** it returns no page text at all (`CONTENT_BLOCKED`) |
| Error leakage | raw exception text, paths and dependency errors never cross the boundary; unknown errors become `SECURITY_OPERATION_FAILED` / `PIPELINE_FAILED` |

Privacy limits to be aware of: anything that is not an entity category (token symbols, protocol and chain names, the user's intent, URLs, spelled-out numbers) reaches the model; the core service logs the sanitized prompt at info level; blocked chat turns are stored in the app's trace database as typed (reviewed earlier, not changed here).

---

## 10. Attack catalogue

| Attack | Stage | Mechanism | Outcome |
|---|---|---|---|
| Seed phrase pasted (any common layout) | 2 | normalised word stream, run + BIP-39 checksum | BLOCK `VALID_BIP39` / `SEED_WORD_RUN` |
| Seed phrase split over messages or hidden in encoding | 2 (+1) | rolling cluster check; decoded views | BLOCK `CROSS_TURN_*` / same codes |
| Private key (hex, base64, WIF, xprv, PEM, Solana, JSON array) | 2 | patterns + base58check + wallet derivation | BLOCK `PRIVATE_*` |
| Connected wallet's key disguised as a tx hash | 2 | derive address, compare | BLOCK `CONNECTED_WALLET_PRIVATE_KEY` |
| API keys, tokens, JWTs, auth headers, RPC keys, DB URLs | 2 | rule catalog | BLOCK `API_CREDENTIAL` and siblings |
| Passwords, PINs, CVV, 2FA/OTP/backup codes | 2 | keyword + value rules | BLOCK `PASSWORD_ASSIGNMENT` / `TWO_FACTOR_CODE` |
| Keystore / wallet vault JSON | 2 | JSON parse (incl. stringified) | BLOCK `KEYSTORE_JSON` |
| Forged placeholders | 2 | exact-prefix regex | BLOCK `PLACEHOLDER_SPOOF` |
| Hidden or invisible instructions | 1 → 2/4 | decode tag/variation characters | BLOCK by Stage 2 or 4, or `UNREADABLE_UNICODE_PAYLOAD` |
| Encoded payloads, nested encodings | 1 → 2/3/4 | bounded multi-format decoding | scanned like visible text; 3+ layers → BLOCK |
| Oversized / decode-bomb input | 1 | byte, candidate, depth limits | BLOCK `*_LIMIT` |
| Prompt injection, jailbreak, role override, prompt extraction | 4 | Prompt Guard 2 on masked views | BLOCK `INJECTION_BLOCK` (or SUSPICIOUS) |
| Injection in web pages / attachments | 4 (EXTERNAL thresholds) | same, stricter bands | BLOCK; `extract` returns nothing |
| Personal data leakage to the LLM | 3 | regex + validators + NER + name lists | masked with placeholders |
| Data hidden inside encodings | 3 | decoded entities → `<REDACTED_ENCODED>` | masked; nested → BLOCK |
| Entity flood | 3 | 512 entity cap | BLOCK `ENTITY_MATCH_LIMIT` |
| Model/infrastructure failure | all | fail closed | BLOCK with a safe reason |

---

## 11. Limits and configuration

| Setting | Default |
|---|---|
| Max prompt size | 65,536 bytes |
| Decode depth / candidates | 2 / 64 |
| Max decoded bytes | min(262,144, 4 × input) |
| Max entities per request | 512 |
| Classifier window / overlap / max windows | 512 / 64 / 64 tokens |
| Person NER threshold | 0.85 |
| History | 5 turns per (user, session); 1,024 scopes; 1 MiB total |
| Timeouts | model load 180 s, inference 90 s, request 120 s (core RPC 150 s) |
| Id size limit | 1,024 bytes each |

Environment: `INPUT_GUARDRAILS_MODEL_PATH`, `_DATABASE_PATH`, `_LOG_PATH`, `_DEVICE`, `_NLP_MODEL`; `INPUT_GUARDRAILS_INJECTION_THRESHOLD` replaces all four thresholds with one value for testing (a value of 1.0 or more **turns injection blocking off**; never use it in production).

---

## 12. Known limitations

- **Classifier:** misses wallet-specific and polite injections and blocks some benign short requests (measured in the test report).
- **Flags are advisory:** `role_spoof`, `authority_claim`, `lookalike_chars` do not change the verdict; SUSPICIOUS only shows a UI warning in core.
- **Private key vs transaction hash:** a 64-hex value next to a tx word is treated as a hash even if it is someone's private key (unless it matches the connected wallet).
- **Names:** the NER model is small and English; the first-name lists are Indian first names; last names and other-region names depend on NER.
- **Encodings Stage 1 does not undo:** ROT13/rotations, reversed text, leetspeak, base32/base58/ascii85, escape sequences, compressed payloads (full list in section 4.3).
- **Bare password** with no assignment shape is not detected; non-English and SLIP-39 recovery phrases are not detected.
- **Attachment JSON wrapping:** attachments are scanned as JSON text, where newlines become `\n` and can hide one-per-line seeds, keys and addresses (not yet fixed).
- **Entity cap:** pages with more than 512 numbers or entities, and lists of bare transaction hashes, are blocked.
- **Scale:** one worker handles requests one at a time; a 64 KB page takes tens of seconds to classify.

---

## 13. Appendix A: block reasons and messages

User-facing text comes from `output/reasons.py`. Main codes:

| Code | Stage |
|---|---|
| `INVALID_ARGUMENT`, `INVALID_SOURCE`, `INVALID_CONTACT_NAMES`, `*_ID_BYTE_LIMIT`, `PIPELINE_BUSY`, `PIPELINE_CLOSED`, `REQUEST_TIMEOUT` | 0 / any |
| `INPUT_BYTE_LIMIT`, `UNREADABLE_UNICODE_PAYLOAD`, `NESTED_UNICODE_PAYLOAD_UNSUPPORTED`, `DECODE_LIMIT`, `DECODE_CANDIDATE_LIMIT`, `DECODE_BYTE_LIMIT`, `DECODE_DEPTH_EXCEEDED` | 1 |
| `VALID_BIP39`, `SEED_WORD_RUN`, `CONTEXTUAL_RECOVERY_PHRASE`, `CROSS_TURN_VALID_BIP39`, `CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE`, `SEED_WORD_REVIEW_REQUIRED` | 2 |
| `PRIVATE_OR_AMBIGUOUS_HEX`, `PRIVATE_KEY_BASE64`, `PRIVATE_KEY_BLOCK`, `CONNECTED_WALLET_PRIVATE_KEY`, `KEYSTORE_JSON` | 2 |
| `API_CREDENTIAL`, `JWT_CREDENTIAL`, `AUTH_HEADER`, `RPC_URL_KEY`, `CONNECTION_STRING`, `ASSIGNED_SECRET`, `PASSWORD_ASSIGNMENT`, `TWO_FACTOR_CODE`, `PLACEHOLDER_SPOOF` | 2 |
| `ENTITY_MATCH_LIMIT`, `NESTED_ENTITY_SOURCE_UNSAFE`, `ENCODED_ENTITY_SOURCE_UNSAFE`, `ENTITY_DETECTION_FAILED`, `ENTITY_STAGE_FAILED` | 3 |
| `INJECTION_BLOCK`, `LOCAL_MODEL_UNAVAILABLE`, `MODEL_LOAD_TIMEOUT`, `INFERENCE_TIMEOUT`, `MODEL_WINDOW_LIMIT`, `MODEL_SCORE_INVALID`, … | 4 |
| `PLACEHOLDER_STORAGE_FAILED`, `VAULT_CLOSED`, `VAULT_CONTRACT_VIOLATION`, `UNCOMMITTED_OUTPUT` | commit |

## 14. Appendix B: flags returned

`nfkc`, `invisible_chars`, `role_spoof`, `placeholder_spoof`, `authority_claim`, `lookalike_chars`, `encoded_content`, `encoded_entity_redacted`, `secret_seed_phrase`, `secret_private_key`, `secret_keystore`, `secret_credential`, `secret_password`, `secret_auth_code`, `seed_word_review`, `audit_unavailable`.

## 15. Appendix C: where the code is

| Area | File |
|---|---|
| Pipeline and stage order | `core/pipeline.py` |
| Stage 1 | `stages/stage1_canonicalization.py` |
| Stage 2 | `stages/stage2_secret_detection.py`, `security/secret_patterns.py`, `security/seed_scan.py`, `security/crypto_checks.py` |
| Stage 3 | `stages/stage3_entity_replacement.py`, `adapters/entity_detector/presidio_detector.py`, `security/span_utils.py`, `security/non_person_terms.py`, `security/indian_names.py` (+ the two name files) |
| Stage 4 | `stages/stage4_injection_detection.py`, `adapters/injection_classifier/`, `config/thresholds.py` |
| Messages | `output/reasons.py` |
| Worker and IPC | `worker.py`, `ipc/channel.py`, `adapters/storage/ipc_vault.py` |
| Core integration | `core/src/firewall/*`, `core/src/mcp/mcp_tools/extract.ts` |
| Tests | `input_guardrails/tests/`, `firewall_tests/` |
