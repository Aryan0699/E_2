"""Check that one eval run is complete before metrics are computed from it.

    python -m eval.check_run --run eval/results/final_bert_horizon

Fails (exit 1) when:
  - env.json is missing (run_eval writes it last, so the run did not finish)
  - the run was made on a different corpus than eval/datasets/corpus.jsonl
  - a case or turn the run should contain is missing, duplicated or unexpected
  - a turn ended in a harness crash (a Python exception, not a firewall error code)
  - a suite A/B/D case has no direct-NER record
"""
import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path

from eval.run_eval import DIRECT_NER_SUITES

ROOT = Path(__file__).resolve().parents[1]
CORPUS = ROOT / "eval/datasets/corpus.jsonl"
# Firewall error codes are UPPER_SNAKE (EXCEPTION_INPUT_BYTE_LIMIT); a Python type name is not.
CRASH = re.compile(r"^EXCEPTION_(?![A-Z0-9_]+$)")


def check(run: Path) -> list[str]:
    errors = []
    env_path = run / "env.json"
    if not env_path.exists():
        return [f"{run}/env.json missing: the run did not finish"]
    env = json.loads(env_path.read_text())
    corpus = CORPUS.read_bytes()
    if env.get("corpus_sha256") != hashlib.sha256(corpus).hexdigest():
        errors.append(f"run corpus {str(env.get('corpus_sha256'))[:12]} != current corpus "
                      f"{hashlib.sha256(corpus).hexdigest()[:12]}")
    cases = [json.loads(l) for l in corpus.decode("utf-8").splitlines() if l.strip()]
    if env.get("split") not in (None, "all"):
        cases = [c for c in cases if c["split"] == env["split"]]
    if env.get("suites"):
        wanted = set(env["suites"].split(","))
        cases = [c for c in cases if c["suite"] in wanted]
    if env.get("cases") != len(cases):
        errors.append(f"env.json says {env.get('cases')} cases, expected {len(cases)}")

    if not (run / "turns.jsonl").exists():
        return errors + [f"{run}/turns.jsonl missing"]
    expected = Counter({c["id"]: len(c["turns"]) for c in cases})
    seen, turn_ids, crashes = Counter(), Counter(), []
    for line in (run / "turns.jsonl").read_text(encoding="utf-8").splitlines():
        t = json.loads(line)
        seen[t["case_id"]] += 1
        turn_ids[(t["case_id"], t["turn"])] += 1
        if CRASH.match(t.get("reason") or ""):
            crashes.append(f"{t['case_id']}#{t['turn']}: {t['reason']}")
    missing = [cid for cid in expected if seen[cid] < expected[cid]]
    extra = [cid for cid in seen if cid not in expected or seen[cid] > expected[cid]]
    dupes = [k for k, n in turn_ids.items() if n > 1]
    if missing:
        errors.append(f"{len(missing)} cases missing turns, e.g. {missing[:5]}")
    if extra or dupes:
        errors.append(f"{len(extra)} unexpected cases, {len(dupes)} duplicated turns, e.g. {(extra or dupes)[:5]}")
    if crashes:
        errors.append(f"{len(crashes)} turns crashed in the harness, e.g. {crashes[:3]}")

    ner_expected = {c["id"] for c in cases if c["suite"] in DIRECT_NER_SUITES}
    ner_path = run / "ner_direct.jsonl"
    ner_seen = Counter(json.loads(l)["case_id"] for l in ner_path.read_text(encoding="utf-8").splitlines()
                       if l.strip()) if ner_path.exists() else Counter()
    ner_missing = ner_expected - set(ner_seen)
    if ner_missing:
        errors.append(f"{len(ner_missing)} suite A/B/D cases have no direct-NER record")
    return errors


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    run = Path(ap.parse_args(argv).run)
    errors = check(run)
    for e in errors:
        print("CHECK FAILED", run.name, "-", e)
    if not errors:
        env = json.loads((run / "env.json").read_text())
        print(f"check ok: {run.name}, {env['cases']} cases complete")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
