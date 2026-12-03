"""Side-by-side comparison of several runs (e.g. NER backends, fixes).

    python -m eval.compare eval/results/baseline_spacy eval/results/ner_bert_small_pii ... [--out eval/results/COMPARISON.md]

For each run uses selection.json (its own R1/R2 thresholds) when present, else designed thresholds.
"""
import argparse
import json
from pathlib import Path

from eval.metrics import HISTORICAL, injection_sets, latency, load, rate, roc_table, suite_table


def row(run: Path):
    cases, turns, _ = load(run)
    m = json.loads((run / "metrics.json").read_text())
    sel = json.loads((run / "selection.json").read_text()) if (run / "selection.json").exists() else {}
    thr = {k: tuple(v) for k, v in sel.get("chosen_thresholds", HISTORICAL).items()}
    env = m["env"]
    out = {"run": run.name, "ner": f'{env["ner_backend"]}', "peak_rss_mb": env["peak_rss_mb"],
           "ner_load_s": env["load_seconds"]["ner"], "wall_s": env["wall_seconds"]}
    for src in ("USER", "EXTERNAL"):
        pos, neg, _ = injection_sets(cases, turns, "test", src)
        r = roc_table(pos, neg) or {}
        out[f"auc_{src}"] = r.get("auc")
        out[f"tpr_{src}"] = rate([x for _, x in pos], thr[src][1])
        out[f"fpr_{src}"] = rate([x for _, x in neg], thr[src][1])
    pii = m["pii_e2e"]["test"]
    out["leak_rate_mapped"] = pii["case_leak_rate_mapped"]
    for cat in ("person_name", "email_id", "phone_number"):
        out[f"leak_{cat}"] = (pii["per_category"].get(cat) or {}).get("leak_rate")
    out["over_redaction"] = pii["over_redaction_case_rate"]
    if sel.get("ner"):
        out["ner_threshold"] = sel["ner"]["threshold"]
        t = sel["ner"].get("test") or {}
        out["sweep_leak_test"] = t.get("case_leak_rate")
        out["sweep_person_f1_test"] = t.get("person_name_f1")
    lat = latency([t for ts in turns.values() for t in ts])
    u = lat.get("USER|<1k", {})
    out["user_<1k_p50_ms"], out["user_<1k_p95_ms"] = u.get("p50_ms"), u.get("p95_ms")
    out["ner_p50_ms_user"] = u.get("ner_p50_ms")
    e = lat.get("EXTERNAL|4-12k", {})
    out["ext_4-12k_p95_ms"] = e.get("p95_ms")
    out["log_leak_hits"] = len(m["log_leakage"]["hits"])
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("runs", nargs="+")
    ap.add_argument("--out", default=None)
    args = ap.parse_args(argv)
    rows = [row(Path(r)) for r in args.runs]
    keys = list(dict.fromkeys(k for r in rows for k in r))
    md = ["| metric | " + " | ".join(r["run"] for r in rows) + " |", "|---|" + "---:|" * len(rows)]
    for k in keys[1:]:
        md.append(f"| {k} | " + " | ".join("" if r.get(k) is None else str(r.get(k)) for r in rows) + " |")
    text = "\n".join(md)
    print(text)
    if args.out:
        Path(args.out).write_text(text + "\n")
        Path(args.out).with_suffix(".json").write_text(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main()
