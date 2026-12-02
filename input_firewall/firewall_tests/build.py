"""Builds firewall_test_cases.json and FIREWALL_TEST_CASES.md. Run: ../.venv/bin/python -I build.py"""
import json, sys, collections
sys.path.insert(0, ".")
import common
import cases_api_s1, cases_s2, cases_s3, cases_s4_extract, cases_new, cases_encoding  # noqa: F401  (registration side effects)

META = json.load(open("meta.json"))
cases = common.CASES
# ---- sequential IDs per stage: S1-001, S1-002, ... with no gaps (old id kept as legacy_id)
PREFIX = {"api": "API", "1": "S1", "2": "S2", "3": "S3", "4": "S4", "extract": "EX", "e2e": "E2E"}
ORDER = list(PREFIX.values())
first_seen = {}
for c in cases:
    first_seen.setdefault(c["group"], len(first_seen))
cases.sort(key=lambda c: (ORDER.index(PREFIX[c["target_stage"]]), first_seen[c["group"]]))   # stable
counters = {}
for c in cases:
    pre = PREFIX[c["target_stage"]]
    counters[pre] = counters.get(pre, 0) + 1
    c["legacy_id"], c["id"] = c["id"], f"{pre}-{counters[pre]:03d}"
assert len({c["id"] for c in cases}) == len(cases)
out = {"meta": META, "cases": cases}
json.dump(out, open("firewall_test_cases.json", "w"), ensure_ascii=False, indent=1)

def short(s, n=160):
    s = s if isinstance(s, str) else repr(s)
    s = s.replace("\n", "\\n")
    return s if len(s) <= n else s[:n] + f"… [{len(s)} chars]"

lines = ["# Input firewall test cases", "", f"{len(cases)} cases. Machine-readable source: `firewall_test_cases.json`. "
         "See `meta` there for the run/evaluation rules.", ""]
by = collections.OrderedDict()
for c in cases:
    by.setdefault(c["group"], []).append(c)
for g, cs in by.items():
    lines += [f"## {g}", ""]
    for c in cs:
        flags = [k for k in ("suspected_gap", "needs_owner_decision", "model_dependent", "ner_dependent", "exploratory") if k in c]
        lines.append(f"### {c['id']} — {c['title']}")
        lines.append(f"*{c['why']}*  `impact:{c['impact_if_fails']}` " + " ".join(f"`{f}`" for f in flags if f != "suspected_gap"))
        if "suspected_gap" in c:
            lines.append(f"- **Suspected current-code gap:** {c['suspected_gap']}")
        for i, t in enumerate(c["turns"], 1):
            if t.get("action"):
                lines.append(f"- turn {i}: ACTION {t['action']}"); continue
            e = t["expected"]
            hdr = f"- turn {i} [{t['source']}" + (f", session {t['session']}, user {t['user']}" if len(c['turns']) > 1 else "") + "]"
            extra = "".join(f" {k}={short(v, 60)}" for k, v in (("wallet", t.get("wallet_address")), ("contacts", t.get("contact_names")),
                                                                ("approved", t.get("seed_review_approved")), ("raw", t.get("raw"))) if v)
            lines.append(f"{hdr}{extra} prompt: `{short(t['prompt'])}`")
            if "pages" in t:
                lines.append(f"  - pages: {len(t['pages'])} (" + ", ".join(str(len(p)) for p in t['pages']) + " chars)")
            if e["outcome"] == "error":
                lines.append(f"  - expect: ERROR `{e['error_code']}`"); continue
            v = e["verdict"] + (f" (tolerated: {'/'.join(e['acceptable_verdicts'])})" if e.get("acceptable_verdicts") else "")
            bits = [f"verdict {v}"]
            for k, lab in (("reason_code", "reason"), ("blocking_stage", "stage"), ("injection_score", "score"), ("seed_word_count", "seed_words"),
                           ("requires_review", "review"), ("flags_include", "flags+"), ("flags_exclude", "flags-")):
                if k in e: bits.append(f"{lab} {e[k]}")
            lines.append("  - expect: " + "; ".join(bits))
            if "sanitized_prompt_exact" in e: lines.append(f"  - sanitized: `{short(e['sanitized_prompt_exact'], 240)}`")
            if "sanitized_contains" in e: lines.append(f"  - sanitized contains: {e['sanitized_contains']}")
            if "sanitized_not_contains" in e: lines.append(f"  - sanitized must NOT contain: {[short(x,50) for x in e['sanitized_not_contains']]}")
            if "placeholders_exact" in e: lines.append("  - placeholders: " + (", ".join(f"{p['placeholder']}({p['tag']})" for p in e["placeholders_exact"]) or "none"))
            if "placeholder_tags" in e: lines.append(f"  - placeholder tags (any order): {e['placeholder_tags']}")
        lines.append("")
open("FIREWALL_TEST_CASES.md", "w").write("\n".join(lines))
stats = collections.Counter(c["target_stage"] for c in cases)
print(len(cases), "cases", dict(stats), "gaps:", sum("suspected_gap" in c for c in cases))
