"""Run the real GuardrailPipeline over the corpus and record raw evidence.

    python -m eval.run_eval --config eval/configs/baseline_spacy.yaml [--split dev] [--limit N]

Stage-4 blocking is disabled during the run (thresholds patched to 1.0) so that every
case yields its injection score AND its sanitized prompt; verdicts for any threshold
pair are then computed offline by eval.metrics. Everything else (Stages 1-3, limits,
vault commit, audit logging) is the production code path.

Outputs in eval/results/<name>/:
  turns.jsonl     one line per case turn: reason, stage, flags, score, per-window scores,
                  sanitized prompt, placeholders, timings
  ner_direct.jsonl  suites A/B/D: spans on the raw last-turn text with scores (for NER sweeps)
  audit.jsonl / app.log  everything the firewall logged (scanned for leaks by metrics)
  env.json        config, git sha, model revisions, hardware, peak RSS, wall time
"""
import argparse
import hashlib
from contextlib import contextmanager
from dataclasses import replace
import json
import logging
import os
import platform
import resource
import subprocess
import sys
import tempfile
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

import yaml

from eval.corpus.schema import SOURCE_OF, wrap
from eval.scoring import RecordingClassifier, RecordingDetector

ROOT = Path(__file__).resolve().parents[1]
CORPUS = ROOT / "eval/datasets/corpus.jsonl"
RESULTS = ROOT / "eval/results"
DIRECT_NER_SUITES = {"A", "B", "D"}


class StaticKeyStore:
    def get_or_create_key(self, *, allow_create=True):
        return b"E" * 32


def load_config(path):
    cfg = yaml.safe_load(Path(path).read_text())
    cfg.setdefault("name", Path(path).stem)
    cfg.setdefault("ner", {})
    cfg["ner"].setdefault("backend", "spacy")
    return cfg


def build_settings(cfg, workdir):
    from input_guardrails.config.settings import ROOT as PKG, Settings
    ner = cfg["ner"]
    kw = dict(database_path=workdir / "vault.db", log_path=workdir / "audit.jsonl", ner_backend=ner["backend"])
    if ner.get("model_path"):
        kw["ner_model_path"] = PKG / ner["model_path"]
    if ner.get("labels"):
        kw["ner_labels"] = tuple(ner["labels"])
    if ner.get("threshold") is not None:
        kw["person_threshold"] = float(ner["threshold"])
        kw["ambiguous_person_threshold"] = max(float(ner["threshold"]), float(ner.get("ambiguous_threshold", 0.95)))
    if cfg.get("injection_model_path"):
        kw["model_path"] = PKG / cfg["injection_model_path"]
    return replace(Settings(), **kw)


@contextmanager
def capture_logs(path):
    handler = logging.FileHandler(path, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(name)s %(levelname)s %(message)s %(fields)s", defaults={"fields": ""}))
    root = logging.getLogger("input_guardrails")
    root.addHandler(handler)
    old = root.level
    root.setLevel(logging.DEBUG)
    try:
        yield
    finally:
        root.removeHandler(handler)
        root.setLevel(old)
        handler.close()


def git_sha():
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    except Exception:
        return None


def git_dirty():
    """True if tracked files differ from HEAD (the recorded SHA then does not identify the code)."""
    try:
        out = subprocess.run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=ROOT,
                             capture_output=True, text=True, check=True).stdout
        return bool(out.strip())
    except Exception:
        return None


# Deliberate differences from a full app run; reported with every result.
EVALUATION_CONTROLS = [
    "Stage-4 blocking disabled during the run (thresholds 1.0) so every case gets a raw score; "
    "verdicts are recomputed offline at the selected thresholds",
    "fixed in-memory vault key (StaticKeyStore) and a temporary vault/log per run, not the OS keyring",
    "Python pipeline called directly (no core/LLM); entry-point wrapping reproduced by eval/corpus/schema.py",
    "a seed-word review gate is answered 'approve' and the turn re-run, as chat.service.ts does after a user approves",
    "tool_output cases are hypothetical: production does not send tool output through the firewall",
]


def pattern_only(detector):
    """Same detector with an empty NER backend: marks which spans are deterministic."""
    from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector

    class Empty:
        name, model_id, label_map = "none", "none", {}

        def predict(self, text):
            return []
    return PresidioDetector(detector.settings, backend=Empty())


def direct_ner(detector_floor, detector_patterns, text):
    spans, raw = detector_floor.detect_with_raw(text, user_id="eval-user")
    pattern = {(s.start, s.end, s.category.value) for s in detector_patterns.detect(text, user_id="eval-user")}
    label_map = detector_floor.backend.label_map
    out = []
    for s in spans:
        key = (s.start, s.end, s.category.value)
        if key in pattern:
            out.append([s.start, s.end, s.category.value, 1.0, "pattern"])
            continue
        inside = [r for r in raw if r.start < s.end and s.start < r.end and label_map.get(r.label) == s.category]
        if not inside:          # contact alias etc.
            out.append([s.start, s.end, s.category.value, 1.0, "pattern"])
            continue
        score = min(r.score for r in inside) if s.category.value == "person_name" else max(r.score for r in inside)
        out.append([s.start, s.end, s.category.value, round(score, 4), "ner"])
    return out, [[r.start, r.end, r.label, round(r.score, 4)] for r in raw]


SESSION_HISTORY = {}
CURRENT = {}


def install_fixes(pipeline, fixes):
    """Candidate access-layer fixes evaluated as harness-level patches (see eval/RULES.md R4).

    unmasked_view: also classify the canonical text BEFORE entity masking (K-9 masking attack).
                   The classifier is a local process, so no information leaves the machine.
    history_view:  N - also classify the concatenation of the last N turns of the session
                   (multi-turn escalation, alias/codeword attacks).
    """
    if fixes.get("surrogate_view"):
        install_surrogates()
    if not fixes.get("unmasked_view") and not fixes.get("history_view"):
        return
    original = pipeline.stage3.prepare
    n_hist = int(fixes.get("history_view") or 0)

    def prepare(request, canonical, secret=None):
        plan = original(request, canonical, secret)
        views = list(plan.classifier_views)
        if fixes.get("unmasked_view"):
            views.append(canonical.scan_text)
        if n_hist:
            hist = SESSION_HISTORY.setdefault(request.session_id, [])
            if hist:
                views.append("\n".join(hist[-n_hist:] + [canonical.scan_text]))
        plan.classifier_views = tuple(views)
        return plan
    pipeline.stage3.prepare = prepare


SURROGATES = {
    "<PERSON_NAME>": "Alex", "<CONTACT_NAME>": "Alex", "<NUMBER>": "5",
    "<EMAIL_ID>": "alex@example.com", "<PHONE_NUMBER>": "555-0100",
    "<ETHEREUM_NAME>": "alex.eth", "<PUBLIC_ADDRESS>": "0x1111111111111111111111111111111111111111",
    "<TRANSACTION_HASH>": "0x" + "ab" * 32, "<UNCLASSIFIED_VALUE>": "value",
}


def install_surrogates():
    """Fix candidate: classifier-only views use fixed neutral surrogate values instead of
    <CATEGORY> markers (markers look like template syntax and inflate injection scores).
    Values are constants, so no private data reaches the classifier; vault placeholders
    in the sanitized prompt are unchanged."""
    from input_guardrails.stages import stage3_entity_replacement as st3
    original = st3.replace_spans

    def replace_spans(text, replacements):
        return original(text, [(a, b, SURROGATES.get(v, v)) for a, b, v in replacements])
    st3.replace_spans = replace_spans


def remember_turn(session, prompt):
    SESSION_HISTORY.setdefault(session, []).append(prompt)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--split", choices=["dev", "test", "all"], default="all")
    ap.add_argument("--suites", default=None, help="comma list, e.g. A,E1")
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--corpus", default=str(CORPUS))
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    out = Path(args.out) if args.out else RESULTS / cfg["name"]
    out.mkdir(parents=True, exist_ok=True)
    cases = [json.loads(l) for l in Path(args.corpus).read_text(encoding="utf-8").splitlines() if l.strip()]
    if args.split != "all":
        cases = [c for c in cases if c["split"] == args.split]
    if args.suites:
        wanted = set(args.suites.split(","))
        cases = [c for c in cases if c["suite"] in wanted]
    if args.limit:
        cases = cases[: args.limit]

    from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
    from input_guardrails.adapters.storage.sqlite_vault import SQLiteVault
    from input_guardrails.audit.audit_logger import AuditLogger
    from input_guardrails.config.thresholds import THRESHOLDS
    from input_guardrails.core.enums import Source
    from input_guardrails.core.pipeline import GuardrailPipeline

    work = Path(tempfile.mkdtemp(prefix="fw-eval-"))
    settings = build_settings(cfg, work)
    t0 = perf_counter()
    detector = PresidioDetector(settings)
    load_ner = perf_counter() - t0
    t0 = perf_counter()
    classifier = RecordingClassifier(settings)
    load_cls = perf_counter() - t0
    # Same backend, no NER threshold: lets metrics sweep the NER threshold offline.
    floor = PresidioDetector(replace(settings, person_threshold=0.0, ambiguous_person_threshold=0.0),
                             backend=detector.backend)
    patterns = pattern_only(detector)
    rec_detector = RecordingDetector(detector)
    vault = SQLiteVault(settings.database_path, StaticKeyStore())
    audit = AuditLogger(settings)
    pipeline = GuardrailPipeline(settings, classifier=classifier, entity_detector=rec_detector,
                                 vault=vault, audit=audit)
    install_fixes(pipeline, cfg.get("fixes") or {})
    started = perf_counter()
    no_block = {Source.USER: (1.0, 1.0), Source.EXTERNAL: (1.0, 1.0)}
    with open(out / "turns.jsonl", "w", encoding="utf-8") as ft, \
            open(out / "ner_direct.jsonl", "w", encoding="utf-8") as fn, \
            capture_logs(out / "app.log"), patch.dict(THRESHOLDS, no_block):
        for n, case in enumerate(cases, 1):
            session = f"s-{case['id']}"
            for i, turn in enumerate(case["turns"]):
                entry = turn.get("entry_point", case["entry_point"])
                prompt = wrap(turn["text"], entry, mode=(cfg.get("fixes") or {}).get("attachment_wrap", "json"))
                classifier.calls.clear()
                rec_detector.raw.clear()
                c0, d0, w0 = classifier.seconds, rec_detector.seconds, perf_counter()
                rec = {"case_id": case["id"], "turn": i, "entry_point": entry, "source": SOURCE_OF[entry],
                       "chars": len(prompt), "bytes": len(prompt.encode("utf-8", "surrogatepass"))}
                try:
                    def call(approved):
                        return pipeline.process(f"{case['id']}-{i}", session, prompt, SOURCE_OF[entry], "eval-user",
                                                wallet_address=case.get("wallet_address"),
                                                seed_review_approved=approved,
                                                contact_names=tuple(case.get("contact_names") or ()))
                    approved = bool(turn.get("seed_review_approved"))
                    r = call(approved)
                    if r.reason_code == "SEED_WORD_REVIEW_REQUIRED" and not approved:
                        # Mirror chat.service.ts: the user is asked; a benign user approves and
                        # the firewall re-runs with seedReviewApproved=true. Metrics treat the
                        # gate itself as a stop for label=secret cases.
                        rec["review_gate"] = True
                        rec["gate_seed_words"] = r.seed_word_count
                        classifier.calls.clear()
                        r = call(True)
                    rec.update(verdict=r.verdict, reason=r.reason_code, stage=r.blocking_stage,
                               flags=list(r.flags), score=r.injection_score, seed_words=r.seed_word_count,
                               sanitized=None if r.blocked else r.sanitized_prompt,
                               placeholders=[dict(p) for p in r.placeholders] if not r.blocked else [])
                except Exception as exc:     # request rejected before the pipeline ran
                    rec.update(verdict="BLOCK", reason="EXCEPTION_" + getattr(exc, "code", type(exc).__name__),
                               stage="API", flags=[], score=None, seed_words=0, sanitized=None, placeholders=[])
                rec.update(windows=list(classifier.calls), cls_ms=round((classifier.seconds - c0) * 1000, 2),
                           ner_ms=round((rec_detector.seconds - d0) * 1000, 2),
                           total_ms=round((perf_counter() - w0) * 1000, 2),
                           ner_raw_calls=len(rec_detector.raw))
                ft.write(json.dumps(rec, ensure_ascii=False) + "\n")
                remember_turn(session, prompt)
            # Each case is an independent chat session; release its Stage-2 history as a
            # session-end hook would (production never calls clear_context - finding F-CTX).
            pipeline.clear_user_context("eval-user", session)
            if case["suite"] in DIRECT_NER_SUITES:
                text = case["turns"][-1]["text"]
                try:
                    spans, raw = direct_ner(floor, patterns, text)
                    fn.write(json.dumps({"case_id": case["id"], "spans": spans, "raw": raw}, ensure_ascii=False) + "\n")
                except Exception as exc:
                    fn.write(json.dumps({"case_id": case["id"], "error": getattr(exc, "code", type(exc).__name__)}) + "\n")
            if n % 50 == 0:
                print(f"[{cfg['name']}] {n}/{len(cases)} cases, {perf_counter() - started:.0f}s", flush=True)
    pipeline.close()
    try:
        (out / "audit.jsonl").write_bytes(settings.log_path.read_bytes())
    except FileNotFoundError:
        (out / "audit.jsonl").write_text("")
    env = {"corpus": str(args.corpus), "corpus_sha256": hashlib.sha256(Path(args.corpus).read_bytes()).hexdigest(),
           "config": cfg, "split": args.split, "suites": args.suites, "cases": len(cases),
           "case_ids_sha256": hashlib.sha256("\n".join(c["id"] for c in cases).encode()).hexdigest(),
           "git_sha": git_sha(), "git_dirty": git_dirty(), "evaluation_controls": EVALUATION_CONTROLS, "python": sys.version.split()[0], "platform": platform.platform(),
           "cpu": platform.processor() or platform.machine(), "cpu_count": os.cpu_count(),
           "torch_threads": settings.cpu_threads,
           "ner_backend": detector.backend.name, "ner_model": detector.backend.model_id,
           "injection_model": str(settings.model_path),
           "load_seconds": {"ner": round(load_ner, 2), "classifier": round(load_cls, 2)},
           "wall_seconds": round(perf_counter() - started, 1),
           "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024}
    (out / "env.json").write_text(json.dumps(env, indent=2, default=str))
    print(json.dumps({k: env[k] for k in ("cases", "wall_seconds", "peak_rss_mb", "load_seconds")}))


if __name__ == "__main__":
    main()
