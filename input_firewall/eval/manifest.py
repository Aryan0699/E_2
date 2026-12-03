"""Record and verify every input of an evaluation run, before any model runs.

    python -m eval.manifest --set final --out eval/results/run_manifest.json [--allow-dirty]

Writes: Git commit (and refuses uncommitted changes to tracked files unless --allow-dirty),
corpus SHA-256 and case counts, conformance-suite SHA-256 and case count, model identity and
per-file SHA-256 (verified), public dataset files (verified against pinned SHA-256), Python
and package versions, the firewall thresholds in code, and the hardware. Exit 1 if any check fails.
"""
import argparse
import hashlib
import importlib.metadata as md
import json
import os
import platform
import subprocess
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORPUS = ROOT / "eval/datasets/corpus.jsonl"
CONFORMANCE = ROOT / "firewall_tests/firewall_test_cases.json"
PACKAGES = ("torch", "transformers", "tokenizers", "huggingface-hub", "safetensors", "gliner", "spacy",
            "presidio-analyzer", "scikit-learn", "numpy", "pandas", "pyyaml", "matplotlib")


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", choices=["final", "all"], default="final")
    ap.add_argument("--out", required=True)
    ap.add_argument("--allow-dirty", action="store_true",
                    help="record the run even if tracked files differ from the commit (the SHA then does not identify the code)")
    args = ap.parse_args(argv)
    sys.path.insert(0, str(ROOT))
    from eval.fetch_models import MODELS, verify as verify_model
    from eval.corpus.fetch_public import verify as verify_public
    from input_guardrails.config.settings import Settings
    from input_guardrails.config.thresholds import DEFAULTS

    problems = []
    dirty = git("status", "--porcelain", "--untracked-files=no")
    if dirty and not args.allow_dirty:
        problems.append("uncommitted changes to tracked files (commit first, or pass --allow-dirty):\n  "
                        + dirty.replace("\n", "\n  "))

    cases = [json.loads(l) for l in CORPUS.read_text(encoding="utf-8").splitlines() if l.strip()]
    conformance = json.loads(CONFORMANCE.read_text())["cases"]
    models = [verify_model(n) for n, m in MODELS.items() if args.set == "all" or m[4]]
    public = verify_public()
    problems += [f"model {m['name']}: {m.get('error')}" for m in models if not m["ok"]]
    problems += [f"public dataset {p['repository']}/{p['file']}: hash mismatch or missing" for p in public if not p["ok"]]

    def versions():
        out = {}
        for p in PACKAGES:
            try:
                out[p] = md.version(p)
            except md.PackageNotFoundError:
                out[p] = None
        return out

    manifest = {
        "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "git": {"commit": git("rev-parse", "HEAD"), "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
                "dirty": bool(dirty)},
        "corpus": {"path": str(CORPUS.relative_to(ROOT)), "sha256": sha256(CORPUS), "cases": len(cases),
                   "by_split": dict(Counter(c["split"] for c in cases)),
                   "by_suite": dict(sorted(Counter(c["suite"] for c in cases).items())),
                   "by_label": dict(Counter(c["label"] for c in cases)),
                   "by_entry_point": dict(Counter(c["entry_point"] for c in cases))},
        "conformance": {"path": str(CONFORMANCE.relative_to(ROOT)), "sha256": sha256(CONFORMANCE),
                        "cases": len(conformance)},
        "models": models,
        "public_datasets": public,
        "firewall_defaults": {"injection": {s.value: list(v) for s, v in DEFAULTS.items()},
                              "ner_person_threshold": Settings().person_threshold},
        "python": sys.version.split()[0],
        "packages": versions(),
        "platform": platform.platform(),
        "cpu": platform.processor() or platform.machine(),
        "cpu_count": os.cpu_count(),
        "problems": problems,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(manifest, indent=2) + "\n")
    for p in problems:
        print("MANIFEST FAILED:", p)
    if not problems:
        print(f"manifest ok: commit {manifest['git']['commit'][:10]}, corpus {manifest['corpus']['sha256'][:12]} "
              f"({len(cases)} cases), {len(models)} models, {len(public)} public files -> {out}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
