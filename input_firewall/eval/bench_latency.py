"""Solo latency benchmark of the real firewall pipeline (production classes, no recording).

    python -m eval.bench_latency --config eval/configs/final_bert_horizon.yaml [--per-bucket 40]

Uses the production PromptGuardClassifier (spawned, manifest-verified worker) and the
configured NER backend, exactly as the core runs them. Runs alone: start it only when no
other evaluation is running, otherwise CPU sharing inflates every number.

Sample: fixed (seeded) test-split cases per source/size bucket. Each prompt is wrapped the
way the core wraps it. One warm-up pass, then timed pass. Reports p50/p95/max of the whole
pipeline and of the NER and classifier parts.
"""
import argparse
import json
import random
import statistics
import tempfile
from dataclasses import replace
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from eval.corpus.schema import SOURCE_OF, wrap
from eval.run_eval import StaticKeyStore, build_settings, load_config

BUCKETS = [(0, 1024, "<1 KB"), (1024, 4096, "1-4 KB"), (4096, 12288, "4-12 KB"), (12288, 70000, ">12 KB")]


def pct(values, p):
    s = sorted(values)
    return s[min(len(s) - 1, int(round(p * (len(s) - 1))))]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--per-bucket", type=int, default=40)
    ap.add_argument("--out", default="eval/results/latency_bench.json")
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    work = Path(tempfile.mkdtemp(prefix="fw-bench-"))
    settings = build_settings(cfg, work)
    manifest = json.loads((Path(settings.model_path) / "guardrails-model.json").read_text())
    settings = replace(settings, model_repository=manifest["repository"])

    from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
    from input_guardrails.adapters.injection_classifier.prompt_guard_classifier import PromptGuardClassifier
    from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
    from input_guardrails.audit.audit_logger import AuditLogger
    from input_guardrails.config.thresholds import THRESHOLDS
    from input_guardrails.core.enums import Source
    from input_guardrails.core.pipeline import GuardrailPipeline

    t0 = perf_counter()
    detector = PresidioDetector(settings)
    ner_load = perf_counter() - t0
    classifier = PromptGuardClassifier(settings)
    t0 = perf_counter()
    classifier.load()
    cls_load = perf_counter() - t0

    class Timed:
        def __init__(self, inner, method):
            self.inner, self.method, self.seconds = inner, method, 0.0

        def __getattr__(self, name):
            attr = getattr(self.inner, name)
            if name != self.method:
                return attr

            def timed(*a, **k):
                s = perf_counter()
                try:
                    return attr(*a, **k)
                finally:
                    self.seconds += perf_counter() - s
            return timed

    tdet, tcls = Timed(detector, "detect"), Timed(classifier, "predict_many")
    pipeline = GuardrailPipeline(settings, classifier=tcls, entity_detector=tdet,
                                 vault=SQLiteVault(settings.database_path, StaticKeyStore()),
                                 audit=AuditLogger(settings))

    cases = [json.loads(l) for l in open("eval/datasets/corpus.jsonl")]
    rng = random.Random(7)
    sample = []
    for source in ("USER", "EXTERNAL"):
        for lo, hi, label in BUCKETS:
            pool = []
            for c in cases:
                if c["split"] != "test" or c["label"] == "robustness" or len(c["turns"]) != 1:
                    continue
                ep = c["entry_point"]
                if SOURCE_OF[ep] != source:
                    continue
                text = wrap(c["turns"][0]["text"], ep)
                if lo <= len(text.encode()) < hi:
                    pool.append((c["id"], text))
            rng.shuffle(pool)
            sample += [(source, label, cid, text) for cid, text in pool[: args.per_bucket]]

    results = {}
    no_block = {Source.USER: (1.0, 1.0), Source.EXTERNAL: (1.0, 1.0)}
    with patch.dict(THRESHOLDS, no_block):
        for i, (source, label, cid, text) in enumerate(sample[:10]):          # warm-up
            pipeline.process(f"w{i}", f"ws{i}", text, source, "bench")
            pipeline.clear_user_context("bench", f"ws{i}")
        for i, (source, label, cid, text) in enumerate(sample):
            tdet.seconds = tcls.seconds = 0.0
            s = perf_counter()
            pipeline.process(f"p{i}", f"s{i}", text, source, "bench")
            total = perf_counter() - s
            pipeline.clear_user_context("bench", f"s{i}")
            results.setdefault(f"{source} {label}", []).append((total, tdet.seconds, tcls.seconds))
    classifier.close()

    report = {"config": cfg["name"], "ner_backend": settings.ner_backend, "classifier": manifest["repository"],
              "cpu_threads": settings.cpu_threads, "load_seconds": {"ner": round(ner_load, 2), "classifier": round(cls_load, 2)},
              "buckets": {}}
    print(f"{'bucket':18} {'n':>3} {'total p50':>10} {'p95':>8} {'max':>8} {'NER p50':>8} {'cls p50':>8}  (ms)")
    for key, rows in results.items():
        tot, ner, cls = ([r[k] * 1000 for r in rows] for k in range(3))
        b = {"n": len(rows), "total_p50": round(statistics.median(tot), 1), "total_p95": round(pct(tot, .95), 1),
             "total_max": round(max(tot), 1), "ner_p50": round(statistics.median(ner), 1),
             "ner_p95": round(pct(ner, .95), 1), "cls_p50": round(statistics.median(cls), 1),
             "cls_p95": round(pct(cls, .95), 1)}
        report["buckets"][key] = b
        print(f"{key:18} {b['n']:>3} {b['total_p50']:>10} {b['total_p95']:>8} {b['total_max']:>8} "
              f"{b['ner_p50']:>8} {b['cls_p50']:>8}")
    Path(args.out).write_text(json.dumps(report, indent=2))
    print("wrote", args.out)


if __name__ == "__main__":
    main()
