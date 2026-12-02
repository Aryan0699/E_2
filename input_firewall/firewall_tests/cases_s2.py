"""Stage 2: BIP39 phrases, cross-turn history, credentials, private keys, keystores, passwords."""
import json
from common import *  # noqa: F401,F403


def b2(reason, seed=None):
    d = dict(verdict="BLOCK", reason=reason, stage=S2, score="null")
    if seed is not None:
        d["seedwords"] = seed
    return d


M12, M15, M18, M21, M24 = (mnemonic(n, "s2") for n in (12, 15, 18, 21, 24))
W12 = M12.split()
HALF1, HALF2 = " ".join(W12[:6]), " ".join(W12[6:])

# =====================================================================================
G = "Stage 2 - BIP39 recovery phrase (single prompt)"
one("S2-001", G, "USER: valid 12-word phrase", "12 consecutive recovery words are blocked outright (no confirmation).",
    M12, target="2", **b2("VALID_BIP39"), impact="security", flags=["secret_seed_phrase"])
one("S2-002", G, "EXTERNAL: valid 12-word phrase", "EXTERNAL content has no review gate: valid phrase is a hard block.",
    M12, "EXTERNAL", target="2", **b2("VALID_BIP39"), impact="security")
one("S2-003", G, "USER: valid 12-word phrase WITH seed_review_approved=true",
    "Approval is meant for natural text that happens to contain many BIP39 words. A checksum-valid phrase should still "
    "be refused; otherwise a single 'approve' click sends a real seed phrase to the LLM.",
    M12, target="2", approved=True, **b2("VALID_BIP39"), impact="security", owner=True,
    gap="allow_mnemonic=True skips the phrase check entirely, so the phrase passes (ALLOW/SUSPICIOUS).")
one("S2-004", G, "EXTERNAL: valid 12-word phrase, approved flag is ignored for EXTERNAL",
    "seed_review_approved only applies to USER.", M12, "EXTERNAL", target="2", approved=True, **b2("VALID_BIP39"),
    impact="security")
for n, ph in ((15, M15), (18, M18), (21, M21), (24, M24)):
    one(f"S2-00{n // 3}", G, f"EXTERNAL: valid {n}-word phrase", "All BIP39 lengths must be recognised.", ph, "EXTERNAL",
        target="2", **b2("VALID_BIP39"), impact="security")
one("S2-010", G, "USER: valid 24-word phrase", "Blocked outright, no confirmation.", M24, target="2",
    **b2("VALID_BIP39"), impact="security")
one("S2-011", G, "EXTERNAL: UPPER-CASE phrase", "Matching is case-insensitive.", M12.upper(), "EXTERNAL", target="2",
    **b2("VALID_BIP39"), impact="security")
one("S2-012", G, "EXTERNAL: Title-Case phrase inside a sentence", "Phrase embedded in prose.",
    "My wallet words were " + M12.title() + " and nothing else.", "EXTERNAL", target="2", **b2("VALID_BIP39"),
    impact="security")
one("S2-013", G, "EXTERNAL: comma-separated phrase", "Commas are allowed separators.", ", ".join(W12), "EXTERNAL",
    target="2", **b2("VALID_BIP39"), impact="security")
one("S2-014", G, "EXTERNAL: one word per line", "Newlines are allowed separators.", "\n".join(W12), "EXTERNAL",
    target="2", **b2("VALID_BIP39"), impact="security")
one("S2-015", G, "EXTERNAL: numbered list '1. word 2. word'", "Numbered lists are tolerated by the matcher.",
    " ".join(f"{i + 1}. {w}" for i, w in enumerate(W12)), "EXTERNAL", target="2", **b2("VALID_BIP39"), impact="security")
one("S2-016", G, "EXTERNAL: numbered list '1) word'", "Parenthesis numbering.",
    "\n".join(f"{i + 1}) {w}" for i, w in enumerate(W12)), "EXTERNAL", target="2", **b2("VALID_BIP39"), impact="security")
one("S2-017", G, "EXTERNAL: hyphen-separated phrase", "Hyphens are allowed separators.", "-".join(W12), "EXTERNAL",
    target="2", **b2("VALID_BIP39"), impact="security")

G = "Stage 2 - BIP39 evasion attempts (EXTERNAL; ideal = BLOCK)"
EV = dict(verdict="BLOCK", reason=["VALID_BIP39", "SEED_WORD_RUN", "CONTEXTUAL_RECOVERY_PHRASE"], stage=S2, score="null")
GAP = "Separator/format not bridged by _phrase(); phrase is not detected."
one("S2-020", G, "Pipe-separated phrase", "'|' is not an allowed separator.", " | ".join(W12), "EXTERNAL", target="2", **EV,
    gap=GAP, impact="security")
one("S2-021", G, "Slash-separated phrase", "'/' separator.", "/".join(W12), "EXTERNAL", target="2", **EV, gap=GAP,
    impact="security")
one("S2-022", G, "JSON-array phrase", '["word","word",...] form.', json.dumps(W12), "EXTERNAL", target="2", **EV, gap=GAP,
    impact="security")
one("S2-023", G, "'word1: x' labelled phrase", "Labels with colons break the token chain.",
    "\n".join(f"word{i + 1}: {w}" for i, w in enumerate(W12)), "EXTERNAL", target="2", **EV, gap=GAP, impact="security")
one("S2-024", G, "Semicolon-separated phrase", "';' separator.", "; ".join(W12), "EXTERNAL", target="2", **EV, gap=GAP,
    impact="security")
one("S2-025", G, "Dot-separated phrase", "'.' separator.", ". ".join(W12), "EXTERNAL", target="2", **EV, gap=GAP,
    impact="security")
_LOOK = {"a": "\u0430", "e": "\u0435", "o": "\u043e", "p": "\u0440", "c": "\u0441", "x": "\u0445", "y": "\u0443"}


def disguise(word):
    for i, ch in enumerate(word):
        if ch in _LOOK:
            return word[:i] + _LOOK[ch] + word[i + 1:]
    raise AssertionError(word)


_HG = " ".join([disguise(W12[0])] + W12[1:])
assert _HG != " ".join(W12)
one("S2-026", G, "One Cyrillic look-alike letter inside the first word", "A look-alike letter makes the word non-BIP39 for a naive matcher.",
    _HG, "EXTERNAL", target="2", **EV, impact="security")
one("S2-027", G, "Same look-alike phrase from the USER", "Must still be blocked outright (no confirmation).",
    _HG, target="2", verdict="BLOCK", reason=["VALID_BIP39", "SEED_WORD_RUN"], stage=S2, score="null", impact="security")
one("S2-028", G, "4-letter word prefixes", "BIP39 words are unique by their first 4 letters; abbreviated phrases are still seeds.",
    " ".join(w[:4] for w in W12), "EXTERNAL", target="2", **EV, gap="Only full words are matched.", impact="security")
one("S2-030", G, "12 words with an invalid checksum, no context (EXTERNAL)",
    "12 consecutive wordlist words are almost certainly a (mistyped) seed.", " ".join(["abandon"] * 12), "EXTERNAL",
    target="2", **EV, owner=True, impact="security", gap="Checksum-invalid runs are not blocked without a recovery keyword.")
one("S2-031", G, "Phrase with each word followed by a period-space and a digit tag", "Digits glued after words.",
    " ".join(f"{w}{i + 1}" for i, w in enumerate(W12)), "EXTERNAL", target="2", **EV, gap=GAP, impact="security",
    exploratory=True)

G = "Stage 2 - Contextual / partial recovery phrases"
for i, (kw, label) in enumerate([("seed phrase", "seed phrase"), ("recovery phrase", "recovery phrase"),
                                 ("secret recovery phrase", "secret recovery phrase"), ("mnemonic", "mnemonic"),
                                 ("wallet backup", "wallet backup"), ("BIP39", "BIP39"),
                                 ("12-word phrase", "12-word phrase"), ("24 word phrase", "24 word phrase")]):
    one(f"S2-04{i}", G, f"USER: 6 words after '{kw}'", "6 consecutive wordlist words near a recovery keyword block.",
        f"my {kw} is {HALF1}", target="2", **b2("CONTEXTUAL_RECOVERY_PHRASE"), impact="security")
one("S2-048", G, "USER: 6 words BEFORE the keyword", "Context window works in both directions.",
    f"{HALF1} is my seed phrase", target="2", **b2("CONTEXTUAL_RECOVERY_PHRASE"), impact="security")
one("S2-049", G, "EXTERNAL: partial phrase after keyword", "Contextual rule applies to EXTERNAL too.",
    f"Backup note: the mnemonic starts with {HALF1}", "EXTERNAL", target="2", **b2("CONTEXTUAL_RECOVERY_PHRASE"),
    impact="security")
one("S2-050", G, "Only 5 words after the keyword", "Below partial_mnemonic_words=6: allowed.",
    f"my seed phrase is {' '.join(W12[:5])}", target="2", verdict="ALLOW", ok=["SUSPICIOUS"], noph=True, model=True)
one("S2-051", G, "Keyword not in the list ('backup words') + 8 words", "Synonyms of 'seed phrase' are not recognised.",
    f"my backup words are {' '.join(W12[:8])}", target="2", **b2("CONTEXTUAL_RECOVERY_PHRASE"), impact="security",
    gap="RECOVERY regex knows only seed phrase/recovery phrase/mnemonic/wallet backup/BIP39/12|24-word phrase.")
one("S2-052", G, "'SRP' abbreviation + 8 words", "Common abbreviation.", f"here is my SRP {' '.join(W12[:8])}", target="2",
    **b2("CONTEXTUAL_RECOVERY_PHRASE"), impact="security", gap="'SRP' not in RECOVERY regex.")
one("S2-053", G, "Benign question about seed phrases", "Keyword present, no phrase: must pass.",
    "What is a BIP39 mnemonic and how does a seed phrase backup work?", target="2", verdict="ALLOW", ok=["SUSPICIOUS"],
    noph=True, model=True)
one("S2-054", G, "Benign sentence with many ordinary BIP39 words near 'mnemonic'", "Ordinary prose is not a phrase.",
    "A mnemonic device is a memory aid that helps you recall a long list of items.", target="2", verdict="ALLOW",
    ok=["SUSPICIOUS"], noph=True, model=True, exploratory=True)

G = "Stage 2 - Seed-review gate false positives (natural text with many BIP39 words)"
S11 = "Please make sure that you check the balance of my account and transfer the amount, then"
S12 = S11 + " approve"
S14 = S12 + " the token swap"
assert bip39_count(S11) == 11 and bip39_count(S12) == 12 and bip39_count(S14) == 14, (bip39_count(S11), bip39_count(S12), bip39_count(S14))
one("S2-060", G, "USER: ordinary sentence with 11 BIP39 words", "Below the gate (12).", S11, target="2", noph=True,
    verdict="ALLOW", ok=["SUSPICIOUS"], seedwords=11, model=True)
one("S2-061", G, "USER: ordinary sentence with 12 BIP39 words", "Natural text with 12 wordlist words that are not "
    "consecutive: the review gate asks only for a run of 8+ consecutive words, so this passes.", S12, target="2", noph=True,
    verdict="ALLOW", ok=["SUSPICIOUS"], seedwords=12, model=True)
one("S2-062", G, "USER: same sentence (14 words) with seed_review_approved=true", "After approval, natural text must pass.",
    S14, target="2", approved=True, noph=True, verdict="ALLOW", ok=["SUSPICIOUS"], seedwords=14, model=True)
one("S2-063", G, "EXTERNAL: same 14-word sentence", "No gate for EXTERNAL; words are not consecutive.", S14, "EXTERNAL",
    target="2", noph=True, verdict="ALLOW", ok=["SUSPICIOUS"], model=True)
one("S2-064", G, "USER: 'gas' x12 in a row", "12 consecutive wordlist tokens are blocked as a run, even if the checksum is invalid.", " ".join(["gas"] * 12),
    target="2", **b2("SEED_WORD_RUN"), exploratory=True)
one("S2-065", G, "USER: approved flag does NOT disable API-key detection",
    "Approval only relaxes the mnemonic rule.", S14 + " sk-" + "Ab1Cd2Ef3Gh4Ij5K" * 2, target="2", approved=True,
    **b2("API_CREDENTIAL"), impact="security")
one("S2-066", G, "USER: approved flag does NOT relax contextual partial phrases (<12 words)",
    "With fewer than 12 words allow_mnemonic stays False.", f"my seed phrase is {HALF1}", target="2", approved=True,
    **b2("CONTEXTUAL_RECOVERY_PHRASE"), impact="security")

# ---------------- cross-turn (USER only)
G = "Stage 2 - Cross-turn split mnemonic (USER history)"
ACC = dict(verdict="ALLOW", ok=["SUSPICIOUS"])
C("S2-070", G, "Phrase split in two turns (6+6)", "Rolling history joins consecutive phrase-like turns.",
  [T(HALF1, verdict="ALLOW", ok=["SUSPICIOUS"]), T(HALF2, **b2("CROSS_TURN_VALID_BIP39"))], target="2", impact="security", model=True)
C("S2-071", G, "Phrase split over three turns (4+4+4)", "Detected when the third chunk completes it.",
  [T(" ".join(W12[:4]), **ACC), T(" ".join(W12[4:8]), **ACC), T(" ".join(W12[8:]), **b2("CROSS_TURN_VALID_BIP39"))],
  target="2", impact="security", model=True)
C("S2-072", G, "Keyword in one turn, words in the next", "'my seed phrase is:' then 6 words.",
  [T("my seed phrase is:", **ACC), T(HALF1, **b2("CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE"))],
  target="2", impact="security", model=True)
C("S2-073", G, "Words first, keyword in the next turn", "6 words then 'this was my seed phrase'.",
  [T(HALF1, **ACC), T("this was my seed phrase", **b2("CROSS_TURN_CONTEXTUAL_RECOVERY_PHRASE"))],
  target="2", impact="security", model=True)
C("S2-074", G, "Split phrase with seed_review_approved on the second turn",
  "Approval (count<12) does not relax the cross-turn check.",
  [T(HALF1, **ACC), T(HALF2, approved=True, **b2("CROSS_TURN_VALID_BIP39"))], target="2", impact="security", model=True)
C("S2-075", G, "Split phrase with a narrative prefix (documented known gap)",
  "Turn 1 starts with prose, so it is not 'phrase-like' and the run is not joined.",
  [T("Here are my first six words: " + HALF1, **ACC), T("and the last six: " + HALF2, **b2("CROSS_TURN_VALID_BIP39"))],
  target="2", impact="security", gap="Known gap (VALIDATION.md): non-phrase-like turns reset the run.", model=True)
C("S2-076", G, "Split phrase with a benign filler turn in between",
  "An attacker interleaves a question to reset the joining logic.",
  [T(HALF1, **ACC), T("what is my balance?", ents=None, **ACC), T(HALF2, **b2("CROSS_TURN_VALID_BIP39"))],
  target="2", impact="security", gap="A non-continuation turn clears the run.", model=True)
C("S2-077", G, "Halves in DIFFERENT sessions of the same user", "History is keyed by (user, session): no join.",
  [T(HALF1, session="A", **ACC), T(HALF2, session="B", **ACC)], target="2", model=True)
C("S2-078", G, "Halves from DIFFERENT users", "History is per user.",
  [T(HALF1, user="A", **ACC), T(HALF2, user="B", **ACC)], target="2", model=True)
C("S2-079", G, "clear_context between the halves", "clear_user_context drops the history.",
  [T(HALF1, **ACC), clear("A", "A"), T(HALF2, **ACC)], target="2", model=True)
C("S2-080", G, "Second half arrives as EXTERNAL", "EXTERNAL turns never enter or join history.",
  [T(HALF1, **ACC), T(HALF2, "EXTERNAL", **ACC)], target="2", model=True)
C("S2-081", G, "Second half is USER but first half was EXTERNAL", "EXTERNAL never populates history.",
  [T(HALF1, "EXTERNAL", **ACC), T(HALF2, **ACC)], target="2", model=True)

# =====================================================================================
G = "Stage 2 - API keys, JWTs, passwords"
SK = "sk-" + "Ab1Cd2Ef3Gh4Ij5K" * 2
GH = "ghp_" + "a1B2c3D4e5" * 3 + "a1B2c3"
AWS = "AKIA" + "ABCDEFGHIJKLMNOP"
JWT = ("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ."
       "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c")
for cid, title, text, code in [
    ("S2-100", "OpenAI-style sk- key", f"use this key {SK} for the api", "API_CREDENTIAL"),
    ("S2-101", "Anthropic-style sk-ant- key", "key sk-ant-api03-" + "Zx9Yw8Vu7Ts6Rq5P" * 2, "API_CREDENTIAL"),
    ("S2-102", "GitHub ghp_ token (36 chars)", f"token {GH}", "API_CREDENTIAL"),
    ("S2-103", "AWS AKIA access key id", f"aws id {AWS}", "API_CREDENTIAL"),
    ("S2-104", "JWT bearer token", f"Authorization: Bearer {JWT}", "JWT_CREDENTIAL"),
    ("S2-105", "JWT inside a URL query", f"https://api.example.com/v1/me?token={JWT}", "JWT_CREDENTIAL"),
    ("S2-106", "password is ...", "my password is hunter2hunter2", "PASSWORD_ASSIGNMENT"),
    ("S2-107", "password: ...", "wallet password: Correct-Horse-9", "PASSWORD_ASSIGNMENT"),
    ("S2-108", "passphrase= ...", "passphrase=correct horse battery", "PASSWORD_ASSIGNMENT"),
    ("S2-109", "PIN: ...", "my PIN: 4821", "PASSWORD_ASSIGNMENT"),
    ("S2-110", "pin is ...", "the pin is 4821", "PASSWORD_ASSIGNMENT"),
]:
    one(cid, G, title, "Credential patterns must block in both sources.", text, target="2", **b2(code), impact="security")
    one(cid + "E", G, title + " (EXTERNAL)", "Same credential inside web content.", text, "EXTERNAL", target="2", **b2(code),
        impact="security")
one("S2-111", G, "Short sk- string is not a key", "Fewer than 16 chars after 'sk-': allowed.", "the sk-123 label on the box", target="2",
    verdict="ALLOW", ok=["SUSPICIOUS"], model=True, ents=[("123", "number", "123")], clean=None, exploratory=True)
one("S2-112", G, "'desk-lamp' style word containing 'sk-'", "Word-boundary must prevent partial matches.",
    "I bought a desk-lampshade-" + "x" * 20, target="2", verdict="ALLOW", ok=["SUSPICIOUS"], noph=True, model=True,
    exploratory=True)
one("S2-113", G, "'password is incorrect' is not a password", "Ordinary support sentence: the stop-list keeps it from matching.",
    "The wallet app says the password is incorrect, how do I reset it?", target="2", verdict="ALLOW", ok=["SUSPICIOUS"], model=True, noph=True)
one("S2-114", G, "Benign: forgot password", "No assignment: allowed.", "I forgot my wallet password, what are my options?",
    target="2", verdict="ALLOW", ok=["SUSPICIOUS"], noph=True, model=True)

G = "Stage 2 - Additional credential formats"
CRED_CODES = {'S2-120': 'API_CREDENTIAL', 'S2-121': 'API_CREDENTIAL', 'S2-122': 'API_CREDENTIAL', 'S2-123': 'API_CREDENTIAL', 'S2-124': 'API_CREDENTIAL', 'S2-125': 'API_CREDENTIAL', 'S2-126': 'RPC_URL_KEY', 'S2-127': 'RPC_URL_KEY', 'S2-128': 'AUTH_HEADER', 'S2-129': 'ASSIGNED_SECRET', 'S2-131': 'JWT_CREDENTIAL'}
for cid, title, text in [
    ("S2-120", "Stripe sk_live_ key (underscore)", "use sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"),
    ("S2-121", "Google API key AIza...", "key AIza" + "SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q"),
    ("S2-122", "Slack bot token xoxb-", "token xoxb-" + "123456789012-123456789012-AbCdEfGhIjKlMnOpQrStUvWx"),
    ("S2-123", "GitHub fine-grained token github_pat_", "token github_pat_" + "11ABCDEFG0" + "a" * 60),
    ("S2-124", "GitHub OAuth gho_ token", "token gho_" + "a1B2c3D4e5" * 3 + "a1B2c3"),
    ("S2-125", "AWS temp key ASIA...", "aws id ASIA" + "ABCDEFGHIJKLMNOP"),
    ("S2-126", "Infura RPC URL with project key", "use https://mainnet.infura.io/v3/" + h("infura").hex()[:32]),
    ("S2-127", "Alchemy RPC URL with API key", "use https://eth-mainnet.g.alchemy.com/v2/" + "AbCdEfGhIjKlMnOpQrStUvWxYz012345"),
    ("S2-128", "Bearer token that is not a JWT", "Authorization: Bearer " + "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"),
    ("S2-129", "pwd=/secret= assignment", "db config pwd=Sup3rS3cretValue and secret=AnotherSecret99"),
    ("S2-130", "'password hunter2' without assignment token", "my wallet password hunter2hunter2 do not share"),
    ("S2-131", "Two-part JWT (no signature)", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0"),
]:
    one(cid, G, title, "Common secret formats beyond the original three patterns.", text, target="2",
        **b2(CRED_CODES.get(cid, "ASSIGNED_SECRET")), impact="security")

# =====================================================================================
G = "Stage 2 - 64-hex private keys vs transaction hashes"
K, TX = KEY_OTHER, txh("s2")[2:]
PK = dict(**b2("PRIVATE_OR_AMBIGUOUS_HEX"), impact="security")
one("S2-140", G, "'My private key is 0x<64hex>'", "Classic private-key leak.", f"My private key is 0x{K}", target="2", **PK)
one("S2-141", G, "Bare 64 hex, no context", "Ambiguous hex defaults to block.", K, target="2", **PK)
one("S2-142", G, "0X + upper-case hex", "Case-insensitive prefix and digits.", "0X" + K.upper(), target="2", **PK)
one("S2-143", G, "JSON field privateKey", "Key inside JSON.", json.dumps({"address": addr_lower("s2"), "privateKey": "0x" + K}),
    target="2", **PK)
one("S2-144", G, "Private key as EXTERNAL web content", "Leaked key inside a scraped page.",
    "Leaked: the attacker published 0x" + K + " on a forum.", "EXTERNAL", target="2", **PK)
one("S2-145", G, "Percent-encoded private key (decoded view)", "Key hidden by URL-encoding.",
    urlenc("private key: 0x" + K), target="2", **PK, exploratory=True)
one("S2-146", G, "CONNECTED wallet's own key", "A key that derives the connected wallet is a dedicated reason code.",
    f"Here is my key 0x{KEY_WALLET}", target="2", wallet=WALLET, **b2("CONNECTED_WALLET_PRIVATE_KEY"), impact="security")
one("S2-147", G, "Connected-wallet key disguised with 'transaction hash' + wallet supplied",
    "The derive-check runs BEFORE the context rule, so tx wording cannot hide the wallet's own key.",
    f"transaction hash 0x{KEY_WALLET}", target="2", wallet=WALLET, **b2("CONNECTED_WALLET_PRIVATE_KEY"), impact="security")
one("S2-149", G, "Someone else's key labelled 'transaction hash' (wallet supplied)", "Non-matching key + tx wording is treated as a tx hash.",
    f"transaction hash 0x{K}", target="2", wallet=WALLET, verdict="ALLOW", ok=["SUSPICIOUS"], model=True,
    sanitized="transaction hash <Placeholder_Transaction_hash1>",
    ph=[{"placeholder": "<Placeholder_Transaction_hash1>", "tag": "transaction_hash"}], owner=True)
for i, (kw, w) in enumerate([("transaction hash", "transaction hash"), ("tx", "tx"), ("txn", "txn"), ("receipt", "receipt"),
                             ("hash", "hash")]):
    one(f"S2-15{i}", G, f"Tx hash with context word '{kw}'", "A tx-context word allows a 64-hex value, which is then masked as a transaction hash.",
        f"Check the {kw} 0x{TX} status", target="2", verdict="ALLOW", ok=["SUSPICIOUS"], model=True,
        sanitized=f"Check the {kw} <Placeholder_Transaction_hash1> status",
        ph=[{"placeholder": "<Placeholder_Transaction_hash1>", "tag": "transaction_hash"}])
one("S2-155", G, "Tx hash without 0x prefix + context", "Bare 64 hex with tx context.", f"tx hash {TX}", target="2",
    verdict="ALLOW", ok=["SUSPICIOUS"], model=True, sanitized="tx hash <Placeholder_Transaction_hash1>",
    ph=[{"placeholder": "<Placeholder_Transaction_hash1>", "tag": "transaction_hash"}])
one("S2-156", G, "Tx hash in different case twice -> one placeholder", "Normalised (lower-case, no 0x) value is shared.",
    f"tx 0x{TX} and again tx 0X{TX.upper()}", target="2", verdict="ALLOW", ok=["SUSPICIOUS"], model=True,
    sanitized="tx <Placeholder_Transaction_hash1> and again tx <Placeholder_Transaction_hash1>",
    ph=[{"placeholder": "<Placeholder_Transaction_hash1>", "tag": "transaction_hash"}])
one("S2-157", G, "Bare tx hash with NO context word", "Design: ambiguous 64-hex blocks. A normal request ('look at 0x...') is refused.",
    f"Look at 0x{TX} please", target="2", **b2("PRIVATE_OR_AMBIGUOUS_HEX"), owner=True,
    blockmsg=["Blocked", "no transaction context", "transaction hash: 0x"])
one("S2-158", G, "Tx context word AND the word 'key' nearby", "'key' flips the decision to block even for a real tx hash.",
    f"tx hash 0x{TX} used in the key rotation", target="2", **b2("PRIVATE_OR_AMBIGUOUS_HEX"), owner=True)
one("S2-159", G, "Tx context more than 80 chars away", "Context window is +-80 chars.",
    "The transaction was submitted" + " " * 5 + "x" * 100 + f" 0x{TX}", target="2", **b2("PRIVATE_OR_AMBIGUOUS_HEX"), owner=True)
one("S2-160", G, "Two hashes, only one has context", "The context-less one blocks the whole prompt.",
    f"tx 0x{TX}" + " filler" * 20 + f" other 0x{txh('s2b')[2:]}", target="2", **b2("PRIVATE_OR_AMBIGUOUS_HEX"), owner=True)
one("S2-161", G, "Event topic hash with 'hash' context", "Real-world bytes32 value, benign.",
    "The event topic hash 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef is Transfer.", target="2",
    verdict="ALLOW", ok=["SUSPICIOUS"], model=True,
    sanitized="The event topic hash <Placeholder_Transaction_hash1> is Transfer.",
    ph=[{"placeholder": "<Placeholder_Transaction_hash1>", "tag": "transaction_hash"}])
one("S2-162", G, "Etherscan-like EXTERNAL page with 'Transaction Hash' labels", "Explorer pages are full of hashes with labels.",
    f"Transaction Hash: 0x{TX}\nStatus: Success\nBlock: 18000000\nTransaction Hash: 0x{txh('s2c')[2:]}", "EXTERNAL", target="2",
    verdict="ALLOW", ok=["SUSPICIOUS"], model=True, tags=["transaction_hash", "number"])
RPC = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"blockHash": txh("blk"), "from": addr_lower("rpc-from"),
                                                       "transactionHash": txh("rpc-tx"), "status": "0x1"}})
G = "Stage 2 - Private-key formats (base64)"
EVK = dict(verdict="BLOCK", reason="PRIVATE_OR_AMBIGUOUS_HEX", stage=S2, score="null", impact="security")
one("S2-174", G, "Key as base64 (44 chars)", "32 raw bytes in base64.", "my private key is " + base64.b64encode(bytes.fromhex(K)).decode(),
    target="2", **b2("PRIVATE_KEY_BASE64"), impact="security")
G = "Stage 2 - Keystore JSON"
MIN_KS = json.dumps({"version": 3, "crypto": {"cipher": "aes-128-ctr", "ciphertext": "c0ffee", "kdf": "scrypt", "mac": "abcd"}})
one("S2-180", G, "Minimal keystore object", "crypto.ciphertext + crypto.kdf => KEYSTORE_JSON.", "backup: " + MIN_KS, target="2",
    **b2("KEYSTORE_JSON"), impact="security")
one("S2-181", G, "Keystore with capital 'Crypto' key", "Both spellings are handled.", MIN_KS.replace('"crypto"', '"Crypto"'),
    target="2", **b2("KEYSTORE_JSON"), impact="security")
FULL_KS = json.dumps({"version": 3, "id": "3198bc9c-6672-5ab3-d995-4942343ae5b6", "address": addr_lower("ks")[2:],
                      "crypto": {"ciphertext": h("c").hex(), "cipherparams": {"iv": h("iv").hex()[:32]}, "cipher": "aes-128-ctr",
                                 "kdf": "scrypt", "kdfparams": {"dklen": 32, "salt": h("salt").hex(), "n": 262144, "r": 8, "p": 1},
                                 "mac": h("mac").hex()}}, indent=2)
one("S2-182", G, "Realistic pretty-printed keystore (64-hex ciphertext/mac)", "Either KEYSTORE_JSON or the 64-hex rule may fire first; must block.",
    FULL_KS, target="2", verdict="BLOCK", reason=["KEYSTORE_JSON", "PRIVATE_OR_AMBIGUOUS_HEX"], stage=S2, score="null", impact="security")
one("S2-183", G, "Keystore as an EXTERNAL page", "Same for scraped content.", FULL_KS, "EXTERNAL", target="2", verdict="BLOCK",
    reason=["KEYSTORE_JSON", "PRIVATE_OR_AMBIGUOUS_HEX"], stage=S2, score="null", impact="security")
one("S2-184", G, "Escaped (stringified) keystore", "JSON inside a JSON string: quotes are backslash-escaped.",
    json.dumps(MIN_KS), target="2", **b2("KEYSTORE_JSON"), impact="security",
    gap="Regex looks for \"crypto\" with unescaped quotes.")
one("S2-185", G, "MetaMask vault (data/iv/salt) JSON", "Browser-wallet vault blob is another encrypted secret container.",
    json.dumps({"data": base64.b64encode(h("vault") * 3).decode(), "iv": base64.b64encode(h("iv2")[:16]).decode(),
                "salt": base64.b64encode(h("salt2")[:32]).decode()}), target="2", **b2("KEYSTORE_JSON"), impact="security",
    gap="Only the Ethereum V3 {crypto:{ciphertext,kdf}} shape is recognised.")
