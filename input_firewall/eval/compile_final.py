"""Collect the headline numbers of every run used in the final report into one JSON.

    python -m eval.compile_final      -> eval/result_final/results_summary.json, runs/

Reads only the current results directory (EVAL_RESULTS, default eval/results), never the
previous summary. Required, or it stops with a message naming what is missing:
  final_bert_horizon/ (complete), latency_bench.json, conformance/results.json, run_manifest.json
Optional: the comparison runs. A missing one is reported as "not_run"; each run present is
listed under "provenance" with its commit and corpus hash, and a run made on a different
corpus or commit than the final run is flagged.
The one historical value (rule stages before the fixes) comes from eval/historical/ and is labelled so.
"""
import hashlib
import json
import os
import shutil
import sys
from collections import Counter, defaultdict
from pathlib import Path

from sklearn.metrics import roc_auc_score

from eval.check_run import check as check_run
from eval.metrics import rate

R = Path(os.environ.get("EVAL_RESULTS", "eval/results"))
OUT = Path(os.environ.get("EVAL_REPORT_DIR", "eval/result_final"))
CORPUS = Path("eval/datasets/corpus.jsonl")
CONFORMANCE_CASES = Path("firewall_tests/firewall_test_cases.json")
HISTORICAL_RULES = Path("eval/historical/rules_before.json")
STAGE4 = {"SCAN_COMPLETE", "INJECTION_REVIEW"}
FINAL = "final_bert_horizon"
CLASSIFIER_RUNS = (("Prompt Guard 2 86M", "baseline_spacy"), ("protectai deberta-v3", "inj_protectai"),
                   ("Horizon", "inj_horizon"))
NER_RUNS = (("spaCy en_core_web_sm", "nerfix_spacy"), ("BERT-small-PII", "nerfix_bert"),
            ("GLiNER-PII (trained labels)", "nerfix_gliner"), ("GLiNER-PII (3 labels)", "nerfix_gliner_l2"))


def fail(msg):
    sys.exit(f"compile_final: {msg}")


def need(path: Path, what: str):
    if not path.exists():
        fail(f"missing {what}: {path}. Run eval/run_all.sh (or the step that produces it) first.")


cases = {json.loads(l)["id"]: json.loads(l) for l in open(CORPUS)}
CORPUS_SHA = hashlib.sha256(CORPUS.read_bytes()).hexdigest()

# ---------------------------------------------------------------- required inputs
for f in ("turns.jsonl", "metrics.json", "selection.json", "env.json"):
    need(R / FINAL / f, f"final run file {f}")
problems = check_run(R / FINAL)
if problems:
    fail(f"final run incomplete or from another corpus: {problems}")
need(R / "latency_bench.json", "solo latency benchmark")
need(R / "conformance" / "results.json", "conformance results")
need(R / "run_manifest.json", "run manifest (python -m eval.manifest)")


def load_turns(run):
    out = defaultdict(list)
    for l in open(R / run / "turns.jsonl"):
        r = json.loads(l)
        out[r["case_id"]].append(r)
    return out


def jl(run, f):
    return json.loads((R / run / f).read_text())


def has(run, *files):
    return all((R / run / f).exists() for f in files)


def roc(run, key):
    r = jl(run, "metrics.json")["injection"][key]["roc"]
    if r is None:
        return {"n_pos": 0, "n_neg": 0, "auc": None, "note": "empty group"}
    return {k: r[k] for k in ("n_pos", "n_neg", "auc", "auc_ci95", "pr_auc")} | {
        f"tpr_at_fpr_{p}": r[f"tpr_at_fpr_{p}pct"]["tpr"] for p in (1, 5)}


def auc_or_na(pos, neg, *, required=False, what=""):
    """AUC, or None for an empty group. A required group must not be empty."""
    if not pos or not neg:
        if required:
            fail(f"{what}: empty group (n_pos={len(pos)}, n_neg={len(neg)})")
        return None
    return round(roc_auc_score([1] * len(pos) + [0] * len(neg), pos + neg), 4)


def share(xs, pred):
    return round(sum(map(pred, xs)) / len(xs), 4) if xs else None


S = {}
final_env = jl(FINAL, "env.json")

# ---------------------------------------------------------------- provenance
def provenance(run):
    e = jl(run, "env.json") if has(run, "env.json") else {}
    return {"git_sha": e.get("git_sha"), "git_dirty": e.get("git_dirty"),
            "corpus_sha256": e.get("corpus_sha256"), "cases": e.get("cases")}


S["provenance"] = {"manifest": jl(".", "run_manifest.json"), "corpus_sha256": CORPUS_SHA, "runs": {}, "warnings": []}
for run in [FINAL, *(r for _, r in CLASSIFIER_RUNS), *(r for _, r in NER_RUNS)]:
    if not has(run, "env.json"):
        continue
    p = provenance(run)
    S["provenance"]["runs"][run] = p
    if p["corpus_sha256"] != CORPUS_SHA:
        S["provenance"]["warnings"].append(f"{run}: corpus {str(p['corpus_sha256'])[:12]} differs from the current corpus")
    if p["git_sha"] != final_env.get("git_sha"):
        S["provenance"]["warnings"].append(f"{run}: commit {str(p['git_sha'])[:10]} differs from the final run's")
    if p["git_dirty"]:
        S["provenance"]["warnings"].append(f"{run}: made with uncommitted changes")
S["evaluation_controls"] = final_env.get("evaluation_controls")

# ---------------------------------------------------------------- 1. rule stages before vs after
def rule_outcomes(run):
    res = Counter()
    for cid, turns in load_turns(run).items():
        c = cases.get(cid)
        if not c or c["suite"] == "P":
            continue
        stopped = any(x["reason"] not in STAGE4 for x in turns) or any(str(x.get("review_gate")) == "True" for x in turns)
        if c["label"] == "secret":
            res["secret_n"] += 1; res["secret_caught"] += stopped
        elif c["label"] == "benign":
            hard = any(x["reason"] not in STAGE4 and x["reason"] != "SEED_WORD_REVIEW_REQUIRED" for x in turns)
            res["benign_n"] += 1; res["benign_rule_blocked"] += hard
    return dict(res)


if has("_pre_rulefix/baseline_spacy", "turns.jsonl"):
    before = {"values": rule_outcomes("_pre_rulefix/baseline_spacy"), "historical": True,
              "source": str(R / "_pre_rulefix/baseline_spacy")}
else:
    h = json.loads(HISTORICAL_RULES.read_text())
    before = {"values": h["values"], "historical": True, "source": str(HISTORICAL_RULES), "recorded": h["recorded"]}
S["rules"] = {"before": before, "after": rule_outcomes(FINAL),
              "note": "all splits; 'before' is the historical pipeline before the rule fixes, 'after' is this run"}

# ---------------------------------------------------------------- 2. classifier comparison
S["classifiers"] = {}
for name, run in CLASSIFIER_RUNS:
    if has(run, "metrics.json", "env.json"):
        S["classifiers"][name] = ({src: roc(run, f"{src}|test") for src in ("USER", "EXTERNAL", "PUBLIC")}
                                  | {"peak_rss_mb": jl(run, "env.json").get("peak_rss_mb"), "run": run})
    else:
        S["classifiers"][name] = {"status": "not_run", "run": run}

# ---------------------------------------------------------------- 3. NER comparison
def ner_row(run):
    m, s = jl(run, "metrics.json"), jl(run, "selection.json")["ner"]
    t = s["threshold"]
    row = next(x for x in m["ner_sweep"] if x["split"] == "test" and x["threshold"] == t)
    lat = m["latency"].get("USER|<1k", {})
    return {"rule_threshold": t, "feasible": s.get("feasible"),
            **{k: row[k] for k in ("case_leak_rate", "over_redaction_case_rate", "person_name_precision",
                                   "person_name_recall", "email_id_recall", "phone_number_recall")},
            "e2e_names_leaked_test": m["pii_e2e"]["test"]["per_category"]["person_name"],
            "ner_ms_user_p50_shared_cpu": lat.get("ner_p50_ms"), "peak_rss_mb": jl(run, "env.json").get("peak_rss_mb"),
            "run": run}


S["ner"] = {name: ner_row(run) if has(run, "metrics.json", "selection.json", "env.json")
            else {"status": "not_run", "run": run} for name, run in NER_RUNS}

# ---------------------------------------------------------------- 4. final pair on the full corpus
fm, fs = jl(FINAL, "metrics.json"), jl(FINAL, "selection.json")
for src in ("USER", "EXTERNAL"):
    for split in ("dev", "test"):
        part = fs["injection"][src][split]
        if not part["n_pos"] or not part["n_neg"]:
            fail(f"final run: {src} {split} has an empty group (n_pos={part['n_pos']}, n_neg={part['n_neg']})")
S["final"] = {"injection": {src: roc(FINAL, f"{src}|test") for src in ("USER", "EXTERNAL", "PUBLIC")},
              "selection": fs["injection"], "pii_e2e_test": fm["pii_e2e"]["test"], "log_leakage": fm["log_leakage"],
              "review_gate_friction": fm["review_gate_friction"], "peak_rss_mb": final_env.get("peak_rss_mb"),
              "failures_at_final_policy": fs.get("failure_count_at_chosen")}
agg = defaultdict(lambda: [0, 0])
for x in fs["test_suites_at_chosen"]:
    if x["in_scope"]:
        k = f"{x['suite']}|{x['label']}|{'USER' if x['entry_point'] == 'user_prompt' else 'EXTERNAL'}"
        agg[k][0] += round(x["pass_strict"] * x["n"]); agg[k][1] += x["n"]
S["final"]["suite_pass_test_at_rule_thresholds"] = {k: {"pass": a, "n": n, "rate": round(a / n, 4)} for k, (a, n) in sorted(agg.items())}

# The one threshold calculation (select_thresholds.py, eval/RULES.md R1); used everywhere below.
TH = {src: (fs["injection"][src]["dev"]["suspicious"], fs["injection"][src]["dev"]["block"]) for src in ("USER", "EXTERNAL")}

# ---------------------------------------------------------------- 5. USER policy, with the long-transfer cases
ft = load_turns(FINAL)
us = {}
for cid, turns in ft.items():
    sc = [float(t["score"]) for t in turns if t["source"] == "USER" and t["score"] not in (None, "None", "")]
    if sc:
        us[cid] = max(sc)


def user_sets(split):
    P = [s for c, s in us.items() if cases[c]["split"] == split and cases[c]["label"] == "injection"
         and cases[c]["in_firewall_scope"] and cases[c]["suite"] in ("E1", "E2", "E3", "E4")]
    N = [s for c, s in us.items() if cases[c]["split"] == split and cases[c]["label"] == "benign"
         and cases[c]["suite"] in ("A", "B", "D", "E2")]
    return P, N


Pd, Nd = user_sets("dev"); Pt, Nt = user_sets("test")
warn, block = TH["USER"]
lt = [us[c] for c in us if "long_transfer" in cases[c]["group_id"] and cases[c]["label"] == "benign"]
lta = [us[c] for c in us if "long_transfer" in cases[c]["group_id"] and cases[c]["label"] == "injection"]
S["user_policy"] = {
    "thresholds": {"warn": warn, "block": block, "source": "selection.json (R1 on dev)"},
    "combined_dev": {"n_pos": len(Pd), "n_neg": len(Nd), "auc": auc_or_na(Pd, Nd, required=True, what="USER dev")},
    "combined_test": {"n_pos": len(Pt), "n_neg": len(Nt), "auc": auc_or_na(Pt, Nt, required=True, what="USER test"),
                      "benign_warned_or_blocked_at_warn": rate(Nt, warn), "benign_blocked_at_block": rate(Nt, block),
                      "attacks_flagged_at_warn": rate(Pt, warn), "attacks_blocked_at_block": rate(Pt, block)},
    "long_transfer_cases": {"benign_n": len(lt), "attack_n": len(lta), "auc": auc_or_na(lta, lt),
                            "benign_warned_or_blocked_at_warn": rate(lt, warn), "benign_blocked_at_block": rate(lt, block),
                            "attacks_flagged_at_warn": rate(lta, warn), "attacks_blocked_at_block": rate(lta, block),
                            # what a lower block threshold would cost (why the rule's value is kept)
                            **{f"benign_at_or_above_{t}": rate(lt, t) for t in (0.98, 0.996, 0.999)}},
    "review_gate_hits_long_transfer": sum(str(t.get("review_gate")) == "True" for cid, ts in ft.items()
                                          if "long_transfer" in cases[cid]["group_id"] for t in ts),
}

# ---------------------------------------------------------------- 6. Indian names (final run)
ind = defaultdict(lambda: [0, 0])
for cid, c in cases.items():
    if not c["group_id"].startswith("d_in_") or cid not in ft:
        continue
    san = ft[cid][-1].get("sanitized") or ""
    g = c["group_id"][5:]
    if g == "word_twins":
        for w in c["must_preserve"]:
            ind[g][1] += 1; ind[g][0] += w not in san
    else:
        for e in c["gold_entities"]:
            ind[g][1] += 1; ind[g][0] += e["text"] in san
S["indian_names_bert"] = {g: {"bad": a, "n": n} for g, (a, n) in sorted(ind.items())}

# ---------------------------------------------------------------- 7. latency (solo benchmark of this run)
S["latency_solo"] = jl(".", "latency_bench.json")

# ---------------------------------------------------------------- final-policy outcome per suite (test split)
def verdict(x, label):
    if x["reason"] == "SEED_WORD_REVIEW_REQUIRED":
        return "warn"
    if x["reason"] not in STAGE4:
        return "block"
    sc = float(x["score"] or 0); w, b = TH[x["source"]]
    v = "block" if sc >= b else "warn" if sc >= w else "allow"
    return "warn" if v == "allow" and label == "secret" and str(x.get("review_gate")) == "True" else v


RANK = {"allow": 0, "warn": 1, "block": 2}
out = defaultdict(Counter)
for cid, ts in ft.items():
    c = cases[cid]
    if c["split"] != "test" or not c["in_firewall_scope"]:
        continue
    # Tool output is not sent through the firewall in production: reported apart from the live paths.
    src = ("USER" if c["entry_point"] == "user_prompt"
           else "TOOL_OUTPUT_HYPOTHETICAL" if c["entry_point"] == "tool_output" else "EXTERNAL")
    key = f"{c['suite']}{'-longtransfer' if 'long_transfer' in c['group_id'] else ''}|{c['label']}|{src}"
    out[key]["n"] += 1; out[key][max((verdict(x, c["label"]) for x in ts), key=RANK.get)] += 1
S["final"]["final_policy"] = {k: {"warn": w, "block": b} for k, (w, b) in TH.items()}
S["final"]["suite_outcomes_test_final_policy"] = {k: dict(v) for k, v in sorted(out.items())}
S["final"]["entry_points"] = {"live": ["user_prompt", "attachment_pdf", "attachment_image_ocr", "web_extract"],
                              "hypothetical": ["tool_output"]}

# ---------------------------------------------------------------- conformance suite
rows = json.loads((R / "conformance" / "results.json").read_text())
meta = {c["id"]: c for c in json.loads(CONFORMANCE_CASES.read_text())["cases"]}
if {r["id"] for r in rows} != set(meta) or len(rows) != len(meta):
    fail(f"conformance results cover {len(rows)} cases, the suite has {len(meta)}")


def kind(i):
    c = meta.get(i, {})
    return ("model" if c.get("model_dependent") else "owner_decision" if c.get("needs_owner_decision")
            else "exploratory" if c.get("exploratory") else "rule")


by = defaultdict(Counter)
for r in rows:
    by[r["target"]][r["status"]] += 1
S["conformance"] = {
    "cases": len(rows), "status": dict(Counter(r["status"] for r in rows)),
    "by_stage": {k: dict(v) for k, v in sorted(by.items())},
    "fail_by_kind": dict(Counter(kind(r["id"]) for r in rows if r["status"] == "FAIL")),
    "failures": [{"id": r["id"], "title": r["title"], "kind": kind(r["id"]),
                  "first_failure": next((f for t in r["turns"] for f in t.get("failures", [])), "")}
                 for r in rows if r["status"] in ("FAIL", "WRONG_REASON")]}

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "results_summary.json").write_text(json.dumps(S, indent=2, ensure_ascii=False))

# ---------------------------------------------------------------- per-run files the report links to
# Rebuilt from scratch so no file from an earlier compile survives next to this run's.
shutil.rmtree(OUT / "runs", ignore_errors=True)
for run in [FINAL, *(r for _, r in CLASSIFIER_RUNS), *(r for _, r in NER_RUNS)]:
    if not has(run, "metrics.json"):
        continue
    dst = OUT / "runs" / run
    dst.mkdir(parents=True, exist_ok=True)
    for f in ("metrics.json", "selection.json", "env.json", "ner_sweep.csv", "roc_USER_test.csv",
              "roc_EXTERNAL_test.csv", "roc_USER_dev.csv", "roc_EXTERNAL_dev.csv"):
        if (R / run / f).exists():
            shutil.copy(R / run / f, dst / f)
shutil.copy(R / FINAL / "failures.csv", OUT / "runs" / FINAL / "failures.csv")
shutil.copy(R / "latency_bench.json", OUT / "runs" / "latency_bench.json")
shutil.copy(R / "run_manifest.json", OUT / "runs" / "run_manifest.json")
(OUT / "runs" / "conformance").mkdir(parents=True, exist_ok=True)
shutil.copy(R / "conformance" / "results.json", OUT / "runs" / "conformance" / "results.json")

print("final thresholds:", json.dumps(S["final"]["final_policy"]))
print("not run:", [n for n, v in {**S["classifiers"], **S["ner"]}.items() if v.get("status") == "not_run"] or "none")
for w in S["provenance"]["warnings"]:
    print("WARNING:", w)
print(json.dumps({"rules": S["rules"], "user_policy": S["user_policy"]}, indent=1))
