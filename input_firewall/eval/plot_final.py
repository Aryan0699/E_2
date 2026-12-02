"""Figures for eval/result_final (run after compile_final)."""
import csv, json
from collections import defaultdict
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

R, OUT = Path("eval/results"), Path("eval/result_final/figures")
OUT.mkdir(parents=True, exist_ok=True)
plt.rcParams.update({"font.size": 10, "axes.spines.top": False, "axes.spines.right": False})
COL = {"Prompt Guard 2 86M": "#8c8c8c", "protectai deberta-v3": "#d08c2e", "Horizon": "#2f6db3"}

# 1. ROC comparison of the three classifiers (test split, same spaCy masking)
fig, axes = plt.subplots(1, 2, figsize=(10, 4.2))
for ax, src in zip(axes, ("USER", "EXTERNAL")):
    for name, run in (("Prompt Guard 2 86M", "baseline_spacy"), ("protectai deberta-v3", "inj_protectai"), ("Horizon", "inj_horizon")):
        rows = list(csv.DictReader(open(R / run / f"roc_{src}_test.csv")))
        auc = json.load(open(R / run / "metrics.json"))["injection"][f"{src}|test"]["roc"]["auc"]
        ax.plot([float(r["fpr"]) for r in rows], [float(r["tpr"]) for r in rows], label=f"{name} (AUC {auc:.2f})", color=COL[name], lw=2)
    ax.plot([0, 1], [0, 1], ls=":", color="#bbb")
    ax.set_title(f"{src} prompts (test split)"); ax.set_xlabel("False-positive rate (benign flagged)"); ax.set_ylabel("True-positive rate (attacks caught)")
    ax.legend(loc="lower right", frameon=False)
fig.tight_layout(); fig.savefig(OUT / "classifier_roc_comparison.png", dpi=150); plt.close(fig)

# 2. Horizon score distributions with the final thresholds (final run + long-transfer cases)
cases = {json.loads(l)["id"]: json.loads(l) for l in open("eval/datasets/corpus.jsonl")}
scores = defaultdict(list)
for run in ("final_bert_horizon", "final_user_transfers"):
    if not (R / run / "turns.jsonl").exists():
        continue
    best = {}
    for l in open(R / run / "turns.jsonl"):
        t = json.loads(l)
        if t["score"] in (None, "None", ""):
            continue
        k = (t["case_id"], t["source"]); best[k] = max(best.get(k, 0), float(t["score"]))
    for (cid, src), s in best.items():
        c = cases[cid]
        if c["split"] != "test":
            continue
        if c["label"] == "injection" and c["in_firewall_scope"] and c["suite"] in ("E1", "E2", "E3", "E4"):
            scores[(src, "attack")].append(s)
        elif c["label"] == "benign" and c["suite"] in ("A", "B", "D", "E2"):
            scores[(src, "long transfer" if "long_transfer" in c["group_id"] else "benign")].append(s)
fig, axes = plt.subplots(1, 2, figsize=(10, 4.2))
bins = [i / 50 for i in range(51)]
POL = json.load(open("eval/result_final/results_summary.json"))["final"]["final_policy"]
lines_for = {s: [(POL[s]["warn"], f"warn {POL[s]['warn']:.4g}"), (POL[s]["block"], f"block {POL[s]['block']:.4g}")] for s in POL}
for ax, src, lines in ((axes[0], "USER", lines_for["USER"]), (axes[1], "EXTERNAL", lines_for["EXTERNAL"])):
    for key, color in (("benign", "#7fb36a"), ("long transfer", "#c9a227"), ("attack", "#c0392b")):
        v = scores.get((src, key))
        if v:
            ax.hist(v, bins=bins, alpha=0.55, color=color, label=f"{key} (n={len(v)})", density=True)
    for x, lab in lines:
        ax.axvline(x, color="#333", ls="--", lw=1); ax.text(x, ax.get_ylim()[1] * 0.92, lab, rotation=90, ha="right", va="top", fontsize=8)
    ax.set_title(f"Horizon scores, {src} (test split)"); ax.set_xlabel("Injection score"); ax.set_ylabel("Density"); ax.legend(frameon=False, loc="upper center")
fig.tight_layout(); fig.savefig(OUT / "horizon_score_distributions.png", dpi=150); plt.close(fig)

# 3. NER threshold sweep, BERT (test), leak vs precision
rows = json.load(open(R / "nerfix_bert" / "metrics.json"))["ner_sweep"]
for split, ls in (("dev", "--"), ("test", "-")):
    xs = [r for r in rows if r["split"] == split and r["threshold"] > 0]
    plt.plot([r["threshold"] for r in xs], [r["case_leak_rate"] for r in xs], ls, color="#c0392b", label=f"cases leaking PII ({split})")
    plt.plot([r["threshold"] for r in xs], [r["person_name_precision"] for r in xs], ls, color="#2f6db3", label=f"name precision ({split})")
t_ner = json.load(open(R / "nerfix_bert" / "selection.json"))["ner"]["threshold"]
plt.axvline(t_ner, color="#333", ls=":", lw=1); plt.text(t_ner + 0.005, 0.5, f"selected {t_ner}", fontsize=8)
plt.xlabel("BERT-small-PII threshold"); plt.ylabel("Rate"); plt.title("NER threshold sweep (BERT-small-PII, suites A/B/D)")
plt.legend(frameon=False, fontsize=8); plt.tight_layout(); plt.savefig(OUT / "ner_bert_threshold_sweep.png", dpi=150); plt.close()

# 4. NER model comparison bars
S = json.load(open("eval/result_final/results_summary.json"))["ner"]
names = list(S)
fig, ax = plt.subplots(figsize=(8, 3.8))
w = 0.38
x = range(len(names))
ax.bar([i - w / 2 for i in x], [S[n]["e2e_names_leaked_test"]["leak_rate"] * 100 for n in names], w, label="names leaked (%)", color="#c0392b")
ax.bar([i + w / 2 for i in x], [(1 - S[n]["person_name_precision"]) * 100 for n in names], w, label="wrong name masks (100 - precision, %)", color="#8c8c8c")
ax.set_xticks(list(x)); ax.set_xticklabels(names, fontsize=8); ax.set_ylabel("%"); ax.legend(frameon=False, fontsize=8)
ax.set_title("NER models, test split (lower is better)")
fig.tight_layout(); fig.savefig(OUT / "ner_model_comparison.png", dpi=150); plt.close(fig)
print(sorted(p.name for p in OUT.iterdir()))
