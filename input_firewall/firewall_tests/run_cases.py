"""Runs firewall_test_cases.json through the real input firewall pipeline (Python only; no core/LLM).

Usage (from input_firewall/):  .venv/bin/python firewall_tests/run_cases.py [--only ID,ID] [--out DIR]
Uses an isolated vault + log under the output dir and the selected Horizon thresholds.

Exit status: 0 when every selected case ran to a result (known FAIL / WRONG_REASON / SOFT cases are
reported, not fatal); 1 when a case crashed in the harness or a case or turn has no result.
"""
import argparse, hashlib, json, os, sys, time, tempfile, traceback
from pathlib import Path

for v in ("INPUT_GUARDRAILS_INJECTION_THRESHOLD", "INPUT_GUARDRAILS_THRESHOLD"):
    os.environ.pop(v, None)
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))

# Use the firewall's own default thresholds (config/thresholds.py), so a re-run after a
# threshold change tests the new values without editing this file.
from input_guardrails.config.thresholds import DEFAULTS as _T          # noqa: E402
from input_guardrails.core.enums import Source as _S                   # noqa: E402
os.environ.update({
    "INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS": str(_T[_S.USER][0]),
    "INPUT_GUARDRAILS_INJ_USER_BLOCK": str(_T[_S.USER][1]),
    "INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS": str(_T[_S.EXTERNAL][0]),
    "INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK": str(_T[_S.EXTERNAL][1]),
})

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--out", default=str(HERE / "results"))
    args = ap.parse_args()
    out = Path(args.out); out.mkdir(parents=True, exist_ok=True)

    from input_guardrails.config.settings import Settings            # noqa: E402
    from input_guardrails.core.exceptions import GuardrailError      # noqa: E402
    from input_guardrails.main import create_guardrail               # noqa: E402

    # Expectations are read once, before the first case, and not reloaded during the run.
    raw_cases = (HERE / "firewall_test_cases.json").read_bytes()
    data = json.loads(raw_cases)
    cases = data["cases"]
    if args.only:
        want = set(args.only.split(","))
        cases = [c for c in cases if c["id"] in want]
        if len(cases) != len(want):
            sys.exit(f"unknown case ids: {sorted(want - {c['id'] for c in cases})}")

    # Start from an empty vault and log: placeholder counters and cross-turn state persist in them,
    # so a reused database makes the expected placeholder numbers and verdicts differ.
    for leftover in out.glob("vault_test.db*"):
        leftover.unlink()
    (out / "guardrails_test.jsonl").unlink(missing_ok=True)
    settings = Settings(database_path=out / "vault_test.db", log_path=out / "guardrails_test.jsonl")
    pipe = create_guardrail(settings)
    pipe.classifier.load()


    def check(e, r):
        """Return (status, [failed assertions]). r is a dict of actual values or {'error': code}."""
        fails = []
        if e["outcome"] == "error":
            if r.get("error") != e["error_code"]:
                fails.append(f"error: expected {e['error_code']} got {r.get('error') or r.get('verdict')}")
            return ("PASS" if not fails else "FAIL"), fails
        if "error" in r:
            return "FAIL", [f"unexpected error {r['error']}"]
        verdict_ok = r["verdict"] == e["verdict"]
        soft = (not verdict_ok) and r["verdict"] in e.get("acceptable_verdicts", [])
        if not verdict_ok and not soft:
            fails.append(f"verdict: expected {e['verdict']} (ok {e.get('acceptable_verdicts', [])}) got {r['verdict']}")
        wrong_reason = False
        if "reason_code" in e:
            want = e["reason_code"] if isinstance(e["reason_code"], list) else [e["reason_code"]]
            if r["reason_code"] not in want:
                if r["verdict"] == "BLOCK" and e["verdict"] == "BLOCK":
                    wrong_reason = True
                fails.append(f"reason_code: expected {want} got {r['reason_code']}")
        for needle in e.get("block_reason_contains", []):
            if needle not in (r.get("block_reason") or ""):
                fails.append(f"block_reason missing {needle!r} (got {r.get('block_reason')!r})")
        if "blocking_stage" in e and r["blocking_stage"] != e["blocking_stage"]:
            fails.append(f"stage: expected {e['blocking_stage']} got {r['blocking_stage']}")
        if "injection_score" in e:
            if e["injection_score"] == "null" and r["injection_score"] is not None:
                fails.append(f"score: expected null got {r['injection_score']}")
            if e["injection_score"] == "present" and r["injection_score"] is None:
                fails.append("score: expected present got null")
        for f in e.get("flags_include", []):
            if f not in r["flags"]:
                fails.append(f"flag missing: {f} (got {r['flags']})")
        for f in e.get("flags_exclude", []):
            if f in r["flags"]:
                fails.append(f"flag unexpected: {f}")
        if "requires_review" in e and r["requires_review"] != e["requires_review"]:
            fails.append(f"requires_review: expected {e['requires_review']} got {r['requires_review']}")
        if "seed_word_count" in e and r["seed_word_count"] != e["seed_word_count"]:
            fails.append(f"seed_word_count: expected {e['seed_word_count']} got {r['seed_word_count']}")
        if not r["blocked"]:
            sp = r["sanitized_prompt"] or ""
            if "sanitized_prompt_exact" in e and sp != e["sanitized_prompt_exact"]:
                fails.append(f"sanitized: expected {e['sanitized_prompt_exact']!r} got {sp!r}")
            for s in e.get("sanitized_contains", []):
                if s not in sp:
                    fails.append(f"sanitized missing {s!r}")
            for s in e.get("sanitized_not_contains", []):
                if s in sp:
                    fails.append(f"sanitized must not contain {s!r}")
            if "placeholders_exact" in e and r["placeholders"] != e["placeholders_exact"]:
                fails.append(f"placeholders: expected {e['placeholders_exact']} got {r['placeholders']}")
            if "placeholder_tags" in e and sorted({p['tag'] for p in r["placeholders"]}) != e["placeholder_tags"]:
                fails.append(f"placeholder tags: expected {e['placeholder_tags']} got {sorted({p['tag'] for p in r['placeholders']})}")
        elif e["verdict"] != "BLOCK" and any(k in e for k in ("sanitized_prompt_exact", "placeholders_exact")):
            pass  # already reported via verdict
        if not fails:
            return ("SOFT" if soft else "PASS"), []
        if wrong_reason and len(fails) == 1:
            return "WRONG_REASON", fails
        return "FAIL", fails


    results = []
    t0 = time.time()
    for n, c in enumerate(cases, 1):
        turn_results, statuses = [], []
        for i, t in enumerate(c["turns"], 1):
            if t.get("action") == "clear_context":
                pipe.clear_user_context(f"{c['id']}-user-{t['user']}", None if t["session"] is None else f"{c['id']}-session-{t['session']}")
                continue
            raw = t.get("raw", {})
            kw = dict(
                prompt_id=raw.get("prompt_id", f"{c['id']}-t{i}"),
                session_id=raw.get("session_id", f"{c['id']}-session-{t['session']}"),
                user_id=raw.get("user_id", f"{c['id']}-user-{t['user']}"),
                prompt=t["prompt"], source=t["source"], wallet_address=t.get("wallet_address"),
                seed_review_approved=bool(t.get("seed_review_approved")),
                contact_names=raw["contact_names"] if "contact_names" in raw else t.get("contact_names", []),
            )
            started = time.time()
            try:
                resp = pipe.process(**kw)
                actual = dict(verdict=resp.verdict, blocked=resp.blocked, reason_code=resp.reason_code,
                              blocking_stage=resp.blocking_stage, block_reason=resp.block_reason, injection_score=resp.injection_score, flags=list(resp.flags),
                              requires_review=resp.requires_review, seed_word_count=resp.seed_word_count,
                              sanitized_prompt=resp.sanitized_prompt, placeholders=list(resp.placeholders))
            except GuardrailError as exc:
                actual = {"error": exc.code}
            except Exception as exc:  # harness-level crash
                actual = {"error": "CRASH:" + type(exc).__name__ + ":" + str(exc)[:200]}
            status, fails = check(t["expected"], actual)
            statuses.append(status)
            turn_results.append(dict(turn=i, status=status, failures=fails, actual=actual,
                                     seconds=round(time.time() - started, 2)))
        order = ["FAIL", "WRONG_REASON", "SOFT", "PASS"]
        overall = next((s for s in order if s in statuses), "PASS")
        results.append(dict(id=c["id"], group=c["group"], title=c["title"], target=c["target_stage"], impact=c["impact_if_fails"],
                            status=overall, suspected_gap=c.get("suspected_gap"), owner=c.get("needs_owner_decision", False),
                            exploratory=c.get("exploratory", False), turns=turn_results))
        print(f"[{n}/{len(cases)}] {c['id']} {overall} ({time.time() - t0:.0f}s)", flush=True)
        json.dump(results, open(out / "results.json", "w"), ensure_ascii=False, indent=1)

    pipe.close()
    counts = {s: sum(r['status'] == s for r in results) for s in ("PASS", "SOFT", "WRONG_REASON", "FAIL")}
    # Completeness: every case and every non-control turn has a result; no harness crash.
    problems = []
    if [r["id"] for r in results] != [c["id"] for c in cases]:
        problems.append(f"{len(results)} results for {len(cases)} cases")
    for c, r in zip(cases, results):
        want_turns = sum(1 for t in c["turns"] if t.get("action") != "clear_context")
        if len(r["turns"]) != want_turns:
            problems.append(f"{c['id']}: {len(r['turns'])} of {want_turns} turns")
    crashes = [f"{r['id']}#{t['turn']}: {t['actual']['error']}" for r in results for t in r["turns"]
               if str(t["actual"].get("error", "")).startswith("CRASH:")]
    if crashes:
        problems.append(f"{len(crashes)} harness crashes, e.g. {crashes[:3]}")
    json.dump({"cases_file_sha256": hashlib.sha256(raw_cases).hexdigest(), "cases": len(cases),
               "selected": args.only or "all", "counts": counts, "crashes": crashes, "problems": problems},
              open(out / "results_meta.json", "w"), indent=1)
    for p in problems:
        print("INCOMPLETE:", p)
    print("DONE", counts)
    return 1 if problems else 0



if __name__ == "__main__":
    sys.exit(main())
