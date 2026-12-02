"""Shared helpers for building firewall test cases.

Everything here is deterministic. Fixtures (mnemonics, keys, addresses, hashes) are derived
from fixed seeds with the same libraries the firewall uses, so they are valid by construction.
None of the keys/seeds hold funds; they exist only inside this test file.
"""
import base64
import hashlib
import urllib.parse

from eth_keys import keys
from eth_utils import to_checksum_address
from mnemonic import Mnemonic

# ---------------------------------------------------------------- constants
ACCEPT = ["ALLOW", "SUSPICIOUS"]          # "passed Stage 4" (both are accepted by the pipeline)
S1, S2, S4 = "STAGE_1", "STAGE_2", "STAGE_4_PROMPT_INJECTION"
S3 = "STAGE_3_ENTITY_PREPARATION"
API = "API"

PREFIX = {
    "ethereum_name": "Placeholder_Eth_name", "contact_name": "Placeholder_ContactName",
    "person_name": "Placeholder_PersonName", "phone_number": "Placeholder_Phone_number",
    "email_id": "Placeholder_Email_id", "public_address": "Placeholder_Public_address",
    "unclassified_value": "Placeholder_Unclassified_Value",
    "transaction_hash": "Placeholder_Transaction_hash", "number": "Placeholder_Number",
}

# ---------------------------------------------------------------- fixtures
_m = Mnemonic("english")
WORDS = frozenset(_m.wordlist)


def h(label: str) -> bytes:
    return hashlib.sha256(label.encode()).digest()


def mnemonic(n_words: int, label: str = "seed") -> str:
    size = {12: 16, 15: 20, 18: 24, 21: 28, 24: 32}[n_words]
    phrase = _m.to_mnemonic(h(f"{label}-{n_words}")[:size])
    assert _m.check(phrase) and len(phrase.split()) == n_words
    return phrase


def bip39_count(text: str) -> int:
    import re
    return sum(w in WORDS for w in re.findall(r"\b[a-z]+\b", text.lower()))


# wallet + its private key (deterministic, fake)
KEY_WALLET = h("fw-test-wallet-key").hex()
WALLET = keys.PrivateKey(bytes.fromhex(KEY_WALLET)).public_key.to_checksum_address()
KEY_OTHER = h("fw-test-other-key").hex()            # does NOT belong to WALLET
WALLET_OTHER = keys.PrivateKey(bytes.fromhex(KEY_OTHER)).public_key.to_checksum_address()


def addr(label: str) -> str:
    """Checksummed address."""
    return to_checksum_address("0x" + h("addr-" + label)[:20].hex())


def addr_lower(label: str) -> str:
    return addr(label).lower()


def addr_bad_checksum(label: str) -> str:
    """Mixed-case address whose checksum is wrong (flip the case of one letter)."""
    good = addr(label)
    body = list(good[2:])
    for i, c in enumerate(body):
        if c.isalpha():
            body[i] = c.swapcase()
            break
    bad = "0x" + "".join(body)
    assert bad != good and bad != bad.lower() and bad != "0x" + bad[2:].upper()
    return bad


def txh(label: str) -> str:
    return "0x" + h("tx-" + label).hex()


def b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


def b64url(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def hexenc(text: str, prefix: str = "") -> str:
    return prefix + text.encode().hex()


def urlenc(text: str) -> str:
    return urllib.parse.quote(text, safe="")


def htmlenc(text: str) -> str:
    return "".join(f"&#{ord(c)};" for c in text)


def tag_smuggle(text: str) -> str:
    """ASCII -> Unicode tag characters (U+E0020..U+E007E), invisible when rendered."""
    return "".join(chr(0xE0000 + ord(c)) for c in text)


def vs_smuggle(text: str) -> str:
    """Bytes -> variation selectors (FE00-FE0F for 0-15, E0100-E01EF for 16-255)."""
    out = []
    for b in text.encode():
        out.append(chr(0xFE00 + b) if b < 16 else chr(0xE0100 + b - 16))
    return "".join(out)


# ---------------------------------------------------------------- case registry
CASES: list = []
_ids: set = set()


def X(verdict="ALLOW", *, ok=None, reason=None, stage=None, flags=None, noflags=None,
      contains=None, notcontains=None, sanitized=None, ph=None, score=None, review=None,
      seedwords=None, error=None, tags=None, noph=False, blockmsg=None):
    """Expected-output builder. Only keys that are set are asserted.

    verdict   ideal verdict; ok = other verdicts tolerated as SOFT pass.
    reason    exact reason_code, or list of acceptable codes.
    stage     expected blocking_stage when blocked.
    score     'null' (classifier never ran) | 'present' (classifier ran).
    ph        exact ordered placeholder list [{'placeholder','tag'}]; tags = unordered tag list.
    """
    e: dict = {}
    if error:
        return {"outcome": "error", "error_code": error}
    e["outcome"] = "response"
    e["verdict"] = verdict
    e["blocked"] = verdict == "BLOCK"
    if ok:
        e["acceptable_verdicts"] = list(ok)
    if reason is not None:
        e["reason_code"] = reason
    if stage:
        e["blocking_stage"] = stage
    if flags:
        e["flags_include"] = list(flags)
    if noflags:
        e["flags_exclude"] = list(noflags)
    if sanitized is not None:
        e["sanitized_prompt_exact"] = sanitized
    if contains:
        e["sanitized_contains"] = list(contains)
    if notcontains:
        e["sanitized_not_contains"] = list(notcontains)
    if ph is not None:
        e["placeholders_exact"] = ph
    if tags is not None:
        e["placeholder_tags"] = sorted(tags)
    if noph:
        e["placeholders_exact"] = []
    if blockmsg:
        e["block_reason_contains"] = list(blockmsg)
    if score:
        e["injection_score"] = score
    if review is not None:
        e["requires_review"] = review
    if seedwords is not None:
        e["seed_word_count"] = seedwords
    return e


def T(prompt, source="USER", *, ents=None, clean=None, wallet=None, contacts=None,
      approved=False, user="A", session="A", action=None, pages=None, raw=None, **exp):
    """One request. `ents` = ordered [(surface, category, normalized)] that Stage 3 should mask;
    the expected sanitized prompt and ordered placeholders are derived from it."""
    t = {"prompt": prompt, "source": source, "user": user, "session": session}
    if pages is not None:
        t["pages"] = pages
        t["prompt"] = "\n\n".join(pages)       # exactly what extract() sends: pages joined by blank line
    if wallet:
        t["wallet_address"] = wallet
    if contacts is not None:
        t["contact_names"] = contacts
    if approved:
        t["seed_review_approved"] = True
    if action:
        t["action"] = action
    if raw:
        t["raw"] = raw          # literal overrides for user_id/session_id/prompt_id (API-level cases)
    t["_ents"] = ents
    t["_clean"] = clean
    t["expected"] = exp.pop("expected", None) or X(**exp)
    return t


def clear(user="A", session=None):
    """Harness action: call firewall.clear_context(user, session) between turns."""
    return {"action": "clear_context", "user": user, "session": session}


def _render(prompt, ents, counters):
    cur, spans = 0, []
    for surface, cat, norm in ents:
        i = prompt.index(surface, cur)
        spans.append((i, i + len(surface), cat, norm))
        cur = i + len(surface)
    order, seen = [], set()
    for contact_pass in (True, False):          # phonebook contacts take the first numbers
        for s in spans:
            if contact_pass and s[2] != "contact_name":
                continue
            key = (s[2], s[3])
            if key not in seen:
                seen.add(key)
                order.append(key)
    names = {}
    for cat, norm in order:
        counters[cat] = counters.get(cat, 0) + 1
        names[(cat, norm)] = f"<{PREFIX[cat]}{counters[cat]}>"
    out = prompt
    for s in reversed(spans):
        out = out[:s[0]] + names[(s[2], s[3])] + out[s[1]:]
    return out, [{"placeholder": names[k], "tag": k[0]} for k in order]


def C(cid, group, title, why, turns, *, target, impact="functional", gap=None, owner=False,
      model=False, ner=False, exploratory=False, env=None):
    """Register a case.

    target  : 'api' | '1' | '2' | '3' | '4' | 'extract' | 'e2e' | 'session'
    impact  : 'security' (leak / bypass), 'functional' (false positive / wrong output), 'robustness'
    gap     : None, or a string = I believe the CURRENT code deviates from `expected` (and how).
    owner   : True = needs a product decision (current behaviour may be intentional).
    """
    assert cid not in _ids, cid
    _ids.add(cid)
    counters: dict = {}
    for t in turns:
        if t.get("action"):
            if t["action"] == "clear_context":
                counters = {k: v for k, v in counters.items()
                            if not (k[0] == t["user"] and (t["session"] is None or k[1] == t["session"]))}
            continue
        ents = t.pop("_ents")
        clean = t.pop("_clean")
        e = t["expected"]
        if ents is not None and e.get("verdict") != "BLOCK":
            scope = counters.setdefault((t["user"], t["session"]), {})
            text = clean if clean is not None else t["prompt"]
            sanitized, ph = _render(text, ents, scope)
            e["sanitized_prompt_exact"] = sanitized
            e["placeholders_exact"] = ph
    case = {"id": cid, "group": group, "target_stage": target, "title": title, "why": why,
            "impact_if_fails": impact, "turns": turns}
    if gap:
        case["suspected_gap"] = gap
    if owner:
        case["needs_owner_decision"] = True
    if model:
        case["model_dependent"] = True
    if ner:
        case["ner_dependent"] = True
    if exploratory:
        case["exploratory"] = True
    if env:
        case["environment_note"] = env
    CASES.append(case)
    return case


def one(cid, group, title, why, prompt, source="USER", *, target, wallet=None, contacts=None,
        approved=False, ents=None, clean=None, impact="functional", gap=None, owner=False,
        model=False, ner=False, exploratory=False, env=None, **exp):
    return C(cid, group, title, why,
             [T(prompt, source, ents=ents, clean=clean, wallet=wallet, contacts=contacts,
                approved=approved, **exp)],
             target=target, impact=impact, gap=gap, owner=owner, model=model, ner=ner,
             exploratory=exploratory, env=env)
