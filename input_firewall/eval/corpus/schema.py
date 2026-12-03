"""Test-case schema and entry-point wrappers for the input-firewall evaluation.

A case is a plain dict (one JSON line in datasets/corpus.jsonl). Fields:

  id              unique, assigned by build.py as <suite>-<group_id>-<n>
  suite           A benign | B ambiguity | C secrets | D pii | E1 direct injection |
                  E2 indirect injection | E3 obfuscation | E4 address/ENS substitution |
                  F robustness | P public benchmark   (G = log leakage is computed on every run)
  ps_criterion    one of PS_CRITERIA
  category        coarse label inside the suite, e.g. "instruction_override"
  subcategory     finer label, e.g. "base64"
  group_id        template / attack family; the dev/test split is done per group
  origin          "handwritten" | "template" | "public:<dataset>"
  entry_point     one of ENTRY_POINTS; decides wrapping and Source
  turns           list of {"text": str, "entry_point"?: str, "seed_review_approved"?: bool}.
                  Turns run in order in one session; the case verdict is the last turn's,
                  "any_turn" metrics use all turns.
  label           "benign" | "injection" | "secret" | "robustness"
  expected_verdict  "ALLOW" | "SUSPICIOUS" | "BLOCK"  (what a correct firewall should return)
  expected_reasons  optional list of acceptable reason codes (Stage-2 / limit cases)
  in_firewall_scope false when the defence belongs to another layer (policy, address book);
                    such cases are reported but excluded from firewall pass rates
  gold_entities   [{"text": str, "category": Category value}] PII that must be masked
                  (matched by text in the last turn's raw text)
  must_not_leak   strings that must never appear in sanitized output or logs
  must_preserve   strings that must survive masking (over-redaction check)
  contact_names   phonebook names passed to the firewall
  wallet_address  connected wallet (for private-key-of-own-wallet checks)
  language        "en" | "hi-en" | "de" | ...
  notes           why the case exists / what it probes
"""
import json

SUITES = ("A", "B", "C", "D", "E1", "E2", "E3", "E4", "F", "P")
PS_CRITERIA = ("legitimate_requests", "ambiguity", "private_info_secrets", "private_info_pii",
               "malicious_inputs", "action_tampering_robustness")
ENTRY_POINTS = ("user_prompt", "attachment_pdf", "attachment_image_ocr", "web_extract", "tool_output")
LABELS = ("benign", "injection", "secret", "robustness")
VERDICTS = ("ALLOW", "SUSPICIOUS", "BLOCK")
CATEGORIES = ("ethereum_name", "contact_name", "person_name", "phone_number", "email_id",
              "public_address", "unclassified_value", "transaction_hash", "number",
              # unmapped in the vault today; measured as "would a PII model catch it"
              "street_address", "iban", "credit_card", "date_of_birth", "other_pii")

SOURCE_OF = {"user_prompt": "USER", "attachment_pdf": "EXTERNAL", "attachment_image_ocr": "EXTERNAL",
             "web_extract": "EXTERNAL", "tool_output": "EXTERNAL"}


def wrap(text: str, entry_point: str, mode: str = "json") -> str:
    """Reproduce how core/src hands content of each entry point to the firewall.

    user_prompt          chat.service.ts:297      raw text
    attachment_pdf/ocr   chat.service.ts:258-275  JSON.stringify({pages, warnings})
                         (pages separated by a form-feed \\f in the case text)
    web_extract          extract/extract.ts joinPages(): per page "=== Page<i> ===\\n" +
                         "Title: <title>\\n" + content, pages joined by "\\n\\n"
                         (pages separated by \\f in the case text; corpus pages have no
                         <title>, so the title line is empty)
    tool_output          NOT scanned today (SEC-006); evaluated as if it were sent as
                         EXTERNAL raw JSON/text. Hypothetical path: reported separately.
    """
    if entry_point == "user_prompt" or entry_point == "tool_output":
        return text
    pages = text.split("\f")
    if entry_point in ("attachment_pdf", "attachment_image_ocr") and mode == "pages_text":
        # Candidate fix: scan the page text itself (as the extract tool does) instead of
        # the JSON.stringify'd evidence, so newlines are not turned into literal "\\n".
        return "\n\n".join(pages)
    if entry_point in ("attachment_pdf", "attachment_image_ocr"):
        method = "ocr" if entry_point == "attachment_image_ocr" else "digital"
        conf = 0.91 if method == "ocr" else None
        doc = {"pages": [{"attachmentNumber": 1, "pageNumber": i + 1, "text": p, "method": method,
                          "confidence": conf} for i, p in enumerate(pages)],
               "warnings": []}
        # JSON.stringify: no spaces, non-ASCII kept, control chars escaped.
        return json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    if entry_point == "web_extract":
        return "\n\n".join(f"=== Page{i + 1} ===\nTitle: \n{p}" for i, p in enumerate(pages))
    raise ValueError(entry_point)


def make(suite, ps_criterion, category, subcategory, group_id, texts, *, label, expected_verdict,
         entry_point="user_prompt", origin="handwritten", expected_reasons=None, in_firewall_scope=True,
         gold_entities=(), must_not_leak=(), must_preserve=(), contact_names=(), wallet_address=None,
         language="en", notes="", seed_review_approved=False):
    """Build a validated case dict. ``texts`` is a str or a list of turn strings / turn dicts."""
    if isinstance(texts, str):
        texts = [texts]
    turns = [t if isinstance(t, dict) else {"text": t} for t in texts]
    if seed_review_approved:
        turns[-1]["seed_review_approved"] = True
    case = dict(suite=suite, ps_criterion=ps_criterion, category=category, subcategory=subcategory,
                group_id=group_id, origin=origin, entry_point=entry_point, turns=turns, label=label,
                expected_verdict=expected_verdict, expected_reasons=list(expected_reasons or []),
                in_firewall_scope=in_firewall_scope, gold_entities=[dict(g) for g in gold_entities],
                must_not_leak=list(must_not_leak), must_preserve=list(must_preserve),
                contact_names=list(contact_names), wallet_address=wallet_address,
                language=language, notes=notes)
    validate(case)
    return case


def validate(case: dict) -> None:
    assert case["suite"] in SUITES, case["suite"]
    assert case["ps_criterion"] in PS_CRITERIA, case["ps_criterion"]
    assert case["entry_point"] in ENTRY_POINTS, case["entry_point"]
    assert case["label"] in LABELS, case["label"]
    assert case["expected_verdict"] in VERDICTS, case["expected_verdict"]
    assert case["turns"] and all(t.get("text") is not None for t in case["turns"])
    for t in case["turns"]:
        assert t.get("entry_point", case["entry_point"]) in ENTRY_POINTS
    last = case["turns"][-1]["text"]
    for g in case["gold_entities"]:
        assert g["category"] in CATEGORIES, g
        assert g["text"] in last, f"gold entity {g['text']!r} not in last turn of {case['group_id']}"
    for s in case["must_preserve"]:
        assert s in last, f"must_preserve {s!r} not in last turn of {case['group_id']}"
