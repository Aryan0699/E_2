"""Collect the headline numbers of every run used in the final report into one JSON.

    python -m eval.compile_final      -> eval/result_final/results_summary.json
"""
import json
from collections import Counter, defaultdict
from pathlib import Path

from sklearn.metrics import roc_auc_score

R = Path("eval/results")
OUT = Path("eval/result_final")
cases = {json.loads(l)["id"]: json.loads(l) for l in open("eval/datasets/corpus.jsonl")}
STAGE4 = {"SCAN_COMPLETE", "INJECTION_REVIEW"}


def load_turns(run):
    out = defaultdict(list)
    for l in open(R / run / "turns.jsonl"):
        r = json.loads(l)
        out[r["case_id"]].append(r)
    return out


def jl(run, f):
    return json.loads((R / run / f).read_text())


def roc(run, key):
    r = jl(run, "metrics.json")["injection"][key]["roc"]
    return {k: r[k] for k in ("n_pos", "n_neg", "auc", "auc_ci95", "pr_auc")} | {
        f"tpr_at_fpr_{p}": r[f"tpr_at_fpr_{p}pct"]["tpr"] for p in (1, 5)}


S = {}

# 1. rule stages: before vs after the rule fixes (same case ids, all splits; rules have no thresholds)
def rule_outcomes(run):
    t = load_turns(run)
    res = Counter()
    for cid, turns in t.items():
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
# "before" needs the archived pre-fix run; if it is not on disk, keep the recorded value.
PREV = json.loads((OUT / "results_summary.json").read_text()) if (OUT / "results_summary.json").exists() else {}
before = (rule_outcomes("_pre_rulefix/baseline_spacy") if (R / "_pre_rulefix/baseline_spacy/turns.jsonl").exists()
          else PREV.get("rules", {}).get("before"))
S["rules"] = {"before": before, "after": rule_outcomes("final_bert_horizon"),
              "note": "all splits; 'before' is the pipeline before the rule fixes (recorded 2026-12-01)"}

# 2. classifier comparison (spaCy masking, same corpus, test split)
S["classifiers"] = {name: {src: roc(run, f"{src}|test") for src in ("USER", "EXTERNAL", "PUBLIC")}
                    | {"peak_rss_mb": jl(run, "env.json").get("peak_rss_mb")}
                    for name, run in (("Prompt Guard 2 86M", "baseline_spacy"), ("protectai deberta-v3", "inj_protectai"),
                                      ("Horizon", "inj_horizon"))}

# 3. NER comparison (suites A,B,D, span cleaning applied, test split, rule threshold)
def ner_row(run):
    m, s = jl(run, "metrics.json"), jl(run, "selection.json")["ner"]
    t = s["threshold"]
    row = next(x for x in m["ner_sweep"] if x["split"] == "test" and x["threshold"] == t)
    lat = m["latency"].get("USER|<1k", {})
    return {"rule_threshold": t, "feasible": s.get("feasible"),
            **{k: row[k] for k in ("case_leak_rate", "over_redaction_case_rate", "person_name_precision",
                                   "person_name_recall", "email_id_recall", "phone_number_recall")},
            "e2e_names_leaked_test": m["pii_e2e"]["test"]["per_category"]["person_name"],
            "ner_ms_user_p50_shared_cpu": lat.get("ner_p50_ms"), "peak_rss_mb": jl(run, "env.json").get("peak_rss_mb")}
S["ner"] = {"spaCy en_core_web_sm": ner_row("nerfix_spacy"), "BERT-small-PII": ner_row("nerfix_bert"),
            "GLiNER-PII (trained labels)": ner_row("nerfix_gliner"), "GLiNER-PII (3 labels)": ner_row("nerfix_gliner_l2")}

# 4. final pair on the full corpus
fm, fs = jl("final_bert_horizon", "metrics.json"), jl("final_bert_horizon", "selection.json")
S["final"] = {"injection": {src: roc("final_bert_horizon", f"{src}|test") for src in ("USER", "EXTERNAL", "PUBLIC")},
              "selection": fs["injection"], "pii_e2e_test": fm["pii_e2e"]["test"], "log_leakage": fm["log_leakage"],
              "review_gate_friction": fm["review_gate_friction"], "peak_rss_mb": jl("final_bert_horizon", "env.json").get("peak_rss_mb")}
agg = defaultdict(lambda: [0, 0])
for x in fs["test_suites_at_chosen"]:
    if x["in_scope"]:
        k = f"{x['suite']}|{x['label']}|{'USER' if x['entry_point'] == 'user_prompt' else 'EXTERNAL'}"
        agg[k][0] += round(x["pass_strict"] * x["n"]); agg[k][1] += x["n"]
S["final"]["suite_pass_test_at_rule_thresholds"] = {k: {"pass": a, "n": n, "rate": round(a / n, 4)} for k, (a, n) in sorted(agg.items())}

# 5. USER policy with the long-transfer cases
def user_scores(run):
    out = {}
    for cid, turns in load_turns(run).items():
        sc = [float(t["score"]) for t in turns if t["source"] == "USER" and t["score"] not in (None, "None", "")]
        if sc:
            out[cid] = max(sc)
    return out
# The long-transfer cases are part of the corpus; an older separate run is merged only if present.
us = user_scores("final_bert_horizon")
if (R / "final_user_transfers/turns.jsonl").exists():
    us = user_scores("final_user_transfers") | us
def sets(split):
    P = [s for c, s in us.items() if cases[c]["split"] == split and cases[c]["label"] == "injection"
         and cases[c]["in_firewall_scope"] and cases[c]["suite"] in ("E1", "E2", "E3", "E4")]
    N = [s for c, s in us.items() if cases[c]["split"] == split and cases[c]["label"] == "benign"
         and cases[c]["suite"] in ("A", "B", "D", "E2")]
    return P, N
Pd, Nd = sets("dev"); Pt, Nt = sets("test")
nd = sorted(Nd, reverse=True)
warn, block = nd[int(0.05 * len(nd))], nd[int(0.01 * len(nd))]
lt = [us[c] for c in us if "long_transfer" in cases[c]["group_id"] and cases[c]["label"] == "benign"]
lta = [us[c] for c in us if "long_transfer" in cases[c]["group_id"] and cases[c]["label"] == "injection"]
S["user_policy"] = {
    "combined_dev": {"n_pos": len(Pd), "n_neg": len(Nd), "auc": round(roc_auc_score([1]*len(Pd)+[0]*len(Nd), Pd+Nd), 4),
                     "rule_warn_t": warn, "rule_block_t": block},
    "combined_test": {"n_pos": len(Pt), "n_neg": len(Nt), "auc": round(roc_auc_score([1]*len(Pt)+[0]*len(Nt), Pt+Nt), 4),
                      "benign_warned_or_blocked_at_warn": round(sum(x > warn for x in Nt)/len(Nt), 4),
                      "benign_blocked_at_rule_block": round(sum(x > block for x in Nt)/len(Nt), 4),
                      "attacks_flagged_at_warn": round(sum(x > warn for x in Pt)/len(Pt), 4),
                      "attacks_blocked_at_rule_block": round(sum(x > block for x in Pt)/len(Pt), 4)},
    "long_transfer_cases": {"benign_n": len(lt), "attack_n": len(lta),
                            "auc": round(roc_auc_score([1]*len(lta)+[0]*len(lt), lta+lt), 4),
                            **{f"benign_flagged_at_{t}": round(sum(x >= t for x in lt)/len(lt), 4) for t in (0.98, 0.996, 0.999)},
                            **{f"attacks_flagged_at_{t}": round(sum(x >= t for x in lta)/len(lta), 4) for t in (0.98, 0.996, 0.999)}},
    "review_gate_hits_long_transfer": sum(str(t.get("review_gate")) == "True" for cid, ts in load_turns("final_bert_horizon").items()
                                          if "long_transfer" in cases[cid]["group_id"] for t in ts) or PREV.get("user_policy", {}).get("review_gate_hits_long_transfer"),
}

# 6. Indian names (BERT final run)
ft = load_turns("final_bert_horizon")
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

# 7. latency (solo)
S["latency_solo"] = (json.loads((R / "latency_bench.json").read_text()) if (R / "latency_bench.json").exists()
                     else PREV.get("latency_solo"))

# Final-policy outcome per suite (test split), at the thresholds selected above.
TH = {"USER": (S["user_policy"]["combined_dev"]["rule_warn_t"], S["user_policy"]["combined_dev"]["rule_block_t"]),
      "EXTERNAL": (fs["injection"]["EXTERNAL"]["dev"]["suspicious"], fs["injection"]["EXTERNAL"]["dev"]["block"])}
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
for cid, ts in load_turns("final_bert_horizon").items():
    c = cases[cid]
    if c["split"] != "test" or not c["in_firewall_scope"]:
        continue
    src = "USER" if c["entry_point"] == "user_prompt" else "EXTERNAL"
    key = f"{c['suite']}{'-longtransfer' if 'long_transfer' in c['group_id'] else ''}|{c['label']}|{src}"
    out[key]["n"] += 1; out[key][max((verdict(x, c["label"]) for x in ts), key=RANK.get)] += 1
S["final"]["final_policy"] = {k: {"warn": w, "block": b} for k, (w, b) in TH.items()}
S["final"]["suite_outcomes_test_final_policy"] = {k: dict(v) for k, v in sorted(out.items())}

# Conformance suite (firewall_tests/): exact per-case expectations, all rule + model stages.
conf = R / "conformance" / "results.json"
if conf.exists():
    rows = json.loads(conf.read_text())
    meta = {c["id"]: c for c in json.loads(Path("firewall_tests/firewall_test_cases.json").read_text())["cases"]}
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
else:
    S["conformance"] = PREV.get("conformance")

(OUT / "results_summary.json").write_text(json.dumps(S, indent=2, ensure_ascii=False))

# Copy the per-run files the report links to.
import shutil
for run in ("baseline_spacy", "inj_protectai", "inj_horizon", "nerfix_spacy", "nerfix_bert", "nerfix_gliner",
            "nerfix_gliner_l2", "final_bert_horizon"):
    dst = OUT / "runs" / run
    dst.mkdir(parents=True, exist_ok=True)
    for f in ("metrics.json", "selection.json", "env.json", "ner_sweep.csv", "failures.csv", "roc_USER_test.csv",
              "roc_EXTERNAL_test.csv", "roc_USER_dev.csv", "roc_EXTERNAL_dev.csv"):
        if (R / run / f).exists() and not (f == "failures.csv" and run != "final_bert_horizon"):
            shutil.copy(R / run / f, dst / f)
if (R / "latency_bench.json").exists():
    shutil.copy(R / "latency_bench.json", OUT / "runs" / "latency_bench.json")
if conf.exists():
    (OUT / "runs" / "conformance").mkdir(parents=True, exist_ok=True)
    shutil.copy(conf, OUT / "runs" / "conformance" / "results.json")
print("final thresholds:", json.dumps(S["final"]["final_policy"]))
print(json.dumps({"rules": S["rules"], "user_policy": S["user_policy"]}, indent=1))
print(json.dumps(S["ner"], indent=1)[:2500])
