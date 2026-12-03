"""Apply the pre-registered rules (eval/RULES.md R1/R2) to a run's DEV data,
then report the chosen operating point on TEST.

    python -m eval.select_thresholds --run eval/results/baseline_spacy

Writes selection.json, failures.csv (at the selected thresholds) and curves (*.png) into the run dir.
"""
import argparse
import json
import random
from pathlib import Path

import numpy as np

from eval.metrics import (SWEEP, case_verdicts, injection_sets, load, rate, roc_table, suite_table,
                          threshold_for_fpr, external_fpr_by_length, summarize_pii, pii_e2e,
                          failures, write_failures)

BUDGETS = {"USER": (0.05, 0.01), "EXTERNAL": (0.10, 0.05)}       # (suspicious FPR, block FPR)


def select_injection(cases, turns):
    out = {}
    for src, (f_s, f_b) in BUDGETS.items():
        pos, neg, uns = injection_sets(cases, turns, "dev", src)
        ns = [x for _, x in neg]
        t_b, t_s = threshold_for_fpr(ns, f_b), threshold_for_fpr(ns, f_s)
        # instability check: how many dev negatives sit above the block threshold
        above = sum(x >= t_b for x in ns) if t_b is not None else 0
        rng = random.Random(11)
        boots = [threshold_for_fpr([rng.choice(ns) for _ in ns], f_b) for _ in range(500)] if ns else []
        t_s = min(t_s, t_b) if t_s is not None and t_b is not None else t_s
        tp, tn, _ = injection_sets(cases, turns, "test", src)
        out[src] = {
            "rule": f"block = t(FPR<={f_b:.0%}), suspicious = t(FPR<={f_s:.0%}) on dev {src} benign",
            "dev": {"n_pos": len(pos), "n_neg": len(ns), "block": t_b, "suspicious": t_s,
                    "tpr_block": rate([x for _, x in pos], t_b), "tpr_flag": rate([x for _, x in pos], t_s),
                    "negatives_above_block": above,
                    "block_bootstrap_p5_p50_p95": [round(float(np.percentile(boots, q)), 4) for q in (5, 50, 95)] if boots else None},
            "test": {"n_pos": len(tp), "n_neg": len(tn),
                     "tpr_block": rate([x for _, x in tp], t_b), "fpr_block": rate([x for _, x in tn], t_b),
                     "tpr_flag": rate([x for _, x in tp], t_s), "fpr_flag": rate([x for _, x in tn], t_s)},
        }
    return out


def select_ner(sweep):
    dev = [r for r in sweep if r["split"] == "dev" and r["threshold"] > 0]
    ok = [r for r in dev if r["over_redaction_case_rate"] <= 0.05 and r["person_name_precision"] >= 0.80]
    if not ok:
        best = min(dev, key=lambda r: (r["over_redaction_case_rate"], r["case_leak_rate"]))
        return {"threshold": best["threshold"], "feasible": False, "dev": best,
                "note": "no threshold met R2 constraints; picked least over-redaction"}
    best = min(ok, key=lambda r: (r["case_leak_rate"], -r["threshold"]))
    test = next(r for r in sweep if r["split"] == "test" and r["threshold"] == best["threshold"])
    return {"threshold": best["threshold"], "feasible": True, "dev": best, "test": test}


def plot(run, cases, turns, sel, sweep):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, axes = plt.subplots(1, 2, figsize=(11, 4.2))
    grid = np.round(np.arange(0, 1.0001, 0.01), 2)
    for ax, src in zip(axes, ("USER", "EXTERNAL")):
        for split, ls in (("dev", "-"), ("test", "--")):
            pos, neg, _ = injection_sets(cases, turns, split, src)
            if not pos or not neg:
                continue
            ax.plot(grid, [rate([x for _, x in pos], t) for t in grid], ls, color="#2563eb", label=f"TPR {split}")
            ax.plot(grid, [rate([x for _, x in neg], t) for t in grid], ls, color="#dc2626", label=f"FPR {split}")
        s = sel["injection"][src]["dev"]
        for t, name in ((s["block"], "block"), (s["suspicious"], "suspicious")):
            if t is not None:
                ax.axvline(t, color="#555", lw=0.8, ls=":")
                ax.text(t, 0.5, f" {name}={t:.3f}", rotation=90, fontsize=8)
        ax.set_title(f"Stage 4 - {src}"); ax.set_xlabel("threshold"); ax.set_ylim(0, 1.02); ax.grid(alpha=.3)
        ax.legend(fontsize=8)
    fig.tight_layout(); fig.savefig(run / "injection_threshold_curves.png", dpi=130); plt.close(fig)
    if sweep:
        fig, ax = plt.subplots(figsize=(6, 4))
        for split, ls in (("dev", "-"), ("test", "--")):
            rows = [r for r in sweep if r["split"] == split and r["threshold"] > 0]
            ax.plot([r["threshold"] for r in rows], [r["case_leak_rate"] for r in rows], ls, color="#dc2626", label=f"leak rate {split}")
            ax.plot([r["threshold"] for r in rows], [r["over_redaction_case_rate"] for r in rows], ls, color="#2563eb", label=f"over-redaction {split}")
            ax.plot([r["threshold"] for r in rows], [r["person_name_precision"] for r in rows], ls, color="#16a34a", label=f"person precision {split}")
        ax.axvline(sel["ner"]["threshold"], color="#555", lw=.8, ls=":")
        ax.set_title(f"NER sweep - {run.name}"); ax.set_xlabel("NER threshold"); ax.grid(alpha=.3); ax.legend(fontsize=7)
        fig.tight_layout(); fig.savefig(run / "ner_threshold_sweep.png", dpi=130); plt.close(fig)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    args = ap.parse_args(argv)
    run = Path(args.run)
    cases, turns, _ = load(run)
    m = json.loads((run / "metrics.json").read_text())
    sel = {"injection": select_injection(cases, turns)}
    if m.get("ner_sweep"):
        sel["ner"] = select_ner(m["ner_sweep"])
    chosen = {src: (v["dev"]["suspicious"], v["dev"]["block"]) for src, v in sel["injection"].items()}
    sel["chosen_thresholds"] = chosen
    sel["test_suites_at_chosen"] = suite_table(cases, turns, chosen, "test")
    sel["test_external_fpr_by_length"] = external_fpr_by_length(cases, turns, chosen, "test")
    # Failing cases at the thresholds this rule selected (the ones the report uses).
    fails = failures(cases, turns, chosen)
    write_failures(run / "failures.csv", fails)
    sel["failure_count_at_chosen"] = len(fails)
    (run / "selection.json").write_text(json.dumps(sel, indent=1, default=str))
    plot(run, cases, turns, sel, m.get("ner_sweep"))
    print(json.dumps({"chosen": chosen, "ner": sel.get("ner", {}).get("threshold")}, default=str))


if __name__ == "__main__":
    main()
