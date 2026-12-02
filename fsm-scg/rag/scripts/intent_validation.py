"""Intent validation: do the FINAL generated contracts of a run express the intended behaviour?

For every intent query in the CSV, the run's final contracts (one per case) are ranked by how well
they match the query; the test passes when the expected case's contract ranks first.
Only the project's embedding model (Qwen3-Embedding) and BM25 are used -- no LLM, no API calls.

Final code = result.contracts[*].source_code in raw_model_outputs.jsonl, which run_experiment /
reprocess_run overwrite with the post-autofix / compile-repair / Slither-repair version. It is
cross-checked against artifacts/generated_contracts/<run>/ (what the evaluator compiled).
"""
import argparse
import csv
import json
import re
from collections import defaultdict
from pathlib import Path

import numpy as np
from rank_bm25 import BM25Okapi

from solidity_rag.retrieval import _embedder
from solidity_rag.util import ROOT, load_yaml, write_json

INSTRUCTION = ("Given a description of required smart-contract behaviour, retrieve the Solidity contract "
               "whose code implements that behaviour")
RRF_K = 60


def split_identifiers(text: str) -> str:
    """requestWithdrawal -> request Withdrawal, MAX_FEE -> MAX FEE, so code tokens match prose."""
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    text = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", text)
    return text.replace("_", " ")


def tokens(text: str) -> list[str]:
    return re.findall(r"[a-z][a-z0-9]+", split_identifiers(text).lower())


def windows(source: str, size: int = 60, stride: int = 40) -> list[str]:
    lines = source.splitlines()
    return ["\n".join(lines[i:i + size]) for i in range(0, max(1, len(lines) - size + stride), stride)] or [source]


def final_contracts(run: str) -> dict[str, dict]:
    out = {}
    gen_dir = ROOT / "artifacts" / "generated_contracts" / run
    metrics = {r["case_id"]: r for r in csv.DictReader(open(ROOT / "artifacts" / "experiments" / run / "generation_metrics.csv", encoding="utf-8"))}
    for line in (ROOT / "artifacts" / "experiments" / run / "raw_model_outputs.jsonl").read_text(encoding="utf-8").splitlines():
        item = json.loads(line)
        contracts = item["result"].get("contracts") or []
        source = "\n\n".join(c.get("source_code", "") for c in contracts if isinstance(c, dict))
        names = re.findall(r"^\s*(?:abstract\s+)?contract\s+(\w+)", source, re.M)
        on_disk = sorted(gen_dir.glob(f"{item['case_id']}_*.sol"))
        disk_text = on_disk[0].read_text(encoding="utf-8") if on_disk else None
        out[item["case_id"]] = {
            "source": source, "contract_names": names,
            "file": on_disk[0].name if on_disk else None,
            "matches_evaluated_file": disk_text is not None and disk_text.strip() == contracts[0]["source_code"].strip(),
            "compiled": metrics.get(item["case_id"], {}).get("compile_status") == "PASS",
        }
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", default="E3_hard20_v11")
    parser.add_argument("--cases", default="data/eval/solidity_intent_test_cases.csv")
    args = parser.parse_args()
    contracts = final_contracts(args.run)
    tests = list(csv.DictReader(open(ROOT / args.cases, encoding="utf-8")))
    case_ids = sorted(contracts)

    # BM25 over whole contracts (identifiers split into words)
    bm25 = BM25Okapi([tokens(contracts[c]["source"]) for c in case_ids])

    # Dense: max similarity over 60-line windows of each contract (long contracts exceed one embedding well)
    config = load_yaml(ROOT / "configs" / "retrieval.yaml")
    model = _embedder(config)
    owners, texts = [], []
    for c in case_ids:
        for w in windows(contracts[c]["source"]):
            owners.append(c); texts.append(w)
    doc_vecs = model.encode(texts, normalize_embeddings=True, batch_size=4, convert_to_numpy=True, show_progress_bar=False)
    q_vecs = model.encode([f"Instruct: {INSTRUCTION}\nQuery:{t['intent_query']}" for t in tests],
                          normalize_embeddings=True, convert_to_numpy=True, show_progress_bar=False)
    owners = np.array(owners)

    rows, per_mode = [], {m: defaultdict(list) for m in ("dense", "bm25", "hybrid")}
    for t, qv in zip(tests, q_vecs):
        sims = doc_vecs @ qv
        dense = {c: float(sims[owners == c].max()) for c in case_ids}
        lexical = dict(zip(case_ids, bm25.get_scores(tokens(t["intent_query"]))))
        rankings = {"dense": sorted(case_ids, key=lambda c: -dense[c]), "bm25": sorted(case_ids, key=lambda c: -lexical[c])}
        fused = defaultdict(float)
        for ranking in rankings.values():
            for pos, c in enumerate(ranking, 1):
                fused[c] += 1 / (RRF_K + pos)
        rankings["hybrid"] = sorted(case_ids, key=lambda c: (-fused[c], c))
        expected = t["expected_case_id"]
        row = {"test_id": t["test_id"], "expected_case_id": expected, "intent_category": t["intent_category"]}
        for mode, ranking in rankings.items():
            rank = ranking.index(expected) + 1
            row[f"{mode}_rank"] = rank
            row[f"{mode}_top1"] = ranking[0]
            per_mode[mode]["rank"].append(rank)
        row["expected_contract_found"] = Path(t["expected_contract"]).stem in contracts[expected]["contract_names"]
        row["expected_compiled"] = contracts[expected]["compiled"]
        rows.append(row)

    def summary(ranks):
        r = np.array(ranks)
        return {"top1": round(float((r == 1).mean()), 3), "top3": round(float((r <= 3).mean()), 3), "mrr": round(float((1 / r).mean()), 3)}

    by_case = defaultdict(list)
    for row in rows:
        by_case[row["expected_case_id"]].append(row["hybrid_rank"])
    result = {
        "run": args.run, "tests": len(rows), "contracts": len(case_ids),
        "final_code_check": {c: {k: v for k, v in contracts[c].items() if k != "source"} for c in case_ids},
        "metrics": {m: summary(per_mode[m]["rank"]) for m in per_mode},
        "hybrid_pass_rate_compiled_cases": summary([r["hybrid_rank"] for r in rows if r["expected_compiled"]]),
        "cases_all_3_intents_pass_hybrid": sum(all(x == 1 for x in v) for v in by_case.values()),
        "expected_contract_name_present": sum(r["expected_contract_found"] for r in rows),
    }
    out = ROOT / "artifacts" / "intent_validation" / args.run
    out.mkdir(parents=True, exist_ok=True)
    write_json(out / "summary.json", result)
    with open(out / "per_test.csv", "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader(); writer.writerows(rows)
    print(json.dumps({k: v for k, v in result.items() if k != "final_code_check"}, indent=2))
    print("final code == evaluated file:", sum(v["matches_evaluated_file"] for v in result["final_code_check"].values()), "/", len(case_ids))
    for row in rows:
        if row["hybrid_rank"] != 1 or row["dense_rank"] != 1:
            print(f"  {row['test_id']:<40} exp {row['expected_case_id']} | dense#{row['dense_rank']} ({row['dense_top1']}) "
                  f"bm25#{row['bm25_rank']} ({row['bm25_top1']}) hybrid#{row['hybrid_rank']} ({row['hybrid_top1']})")
    print(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
