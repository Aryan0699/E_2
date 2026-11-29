"""FSM-guided RAG experiment (separate from scripts/run_experiment.py; existing runs are never touched).

Per case: retrieve (same as E3) -> seed FSM from spec (no LLM) -> LLM completes FSM -> deterministic FSM checks
(+ fix rounds) -> LLM generates code from spec + evidence + FSM -> compile repair (existing) -> FSM conformance
repair (new) -> Slither-High repair (existing). Same embedding model and same generator LLM; no other model.

Output: artifacts/experiments/<run-id>/ with the same files as run_experiment.py (so evaluate_generation and
report work unchanged) plus fsm_designs.jsonl. Refuses to reuse a run id unless --resume.
"""
import argparse
import json
from pathlib import Path

from dotenv import load_dotenv

from solidity_rag.fsm import CODE_FSM_SECTION, FSM_FIX_PROMPT, FSM_PROMPT, FSM_SCHEMA, check_fsm, fsm_conformance_repair, seed_from_spec
from solidity_rag.generation import _chat_json, _parse_json, build_context, map_evidence_labels, normalize_status, repair_source
from solidity_rag.repair import compile_and_repair, security_repair
from solidity_rag.util import ROOT, load_yaml, write_json

load_dotenv(ROOT / ".env", override=False)
FAILED = {"provider_error", "runner_error", "quota_interrupted"}
REQUIRED = {"status", "compiler_version", "contracts", "requirements_mapping", "assumptions", "unimplemented_requirements", "known_limitations"}


class Quota(Exception):
    pass


class CountingLLM:
    """Wraps the generator calls so every request is counted and a daily-quota error stops the run."""

    def __init__(self, generator: dict):
        self.generator, self.calls = generator, 0

    def json(self, prompt_messages: list[dict]) -> tuple[str | None, str | None]:
        self.calls += 1
        raw, error = _chat_json(prompt_messages, self.generator)
        if raw is None and str(error).startswith("DAILY_QUOTA"):
            raise Quota(error)
        return raw, error

    def repair(self, source: str, problems: str, requirements: list[str]) -> tuple[str | None, str]:
        self.calls += 1
        fixed, note = repair_source(source, problems, requirements, self.generator)
        if fixed is None and "DAILY_QUOTA" in note:
            raise Quota(note)
        return fixed, note


def design_fsm(case: dict, seed: dict, llm: CountingLLM, fix_rounds: int) -> dict:
    spec = json.dumps(case["approved_specification"], indent=2, ensure_ascii=False)
    prompt = FSM_PROMPT.format(schema=FSM_SCHEMA, seed=json.dumps(seed, indent=2, ensure_ascii=False),
                               spec=spec, request=case["user_prompt"][:2400])
    raw, error = llm.json([{"role": "user", "content": prompt}])
    if raw is None:
        return {"fsm": None, "issues": [f"provider_error: {error}"], "fix_log": []}
    try:
        fsm = _parse_json(raw)
    except json.JSONDecodeError as exc:
        return {"fsm": None, "issues": [f"malformed FSM JSON: {exc}"], "fix_log": []}
    issues, initial, log = check_fsm(fsm, seed), None, []
    initial = list(issues)
    for round_number in range(1, fix_rounds + 1):
        if not issues:
            break
        raw, error = llm.json([{"role": "user", "content": FSM_FIX_PROMPT.format(
            issues="\n".join(f"- {i}" for i in issues), seed=json.dumps(seed, ensure_ascii=False),
            fsm=json.dumps(fsm, ensure_ascii=False))}])
        try:
            candidate = _parse_json(raw) if raw else None
        except json.JSONDecodeError:
            candidate = None
        new_issues = check_fsm(candidate, seed) if candidate else None
        accepted = new_issues is not None and len(new_issues) < len(issues)
        log.append({"round": round_number, "accepted": accepted, "issues_before": len(issues),
                    "issues_after": None if new_issues is None else len(new_issues), **({} if raw else {"error": error})})
        if accepted:
            fsm, issues = candidate, new_issues
    return {"fsm": fsm, "issues_initial": initial, "issues": issues, "fix_log": log,
            "seed_exceptions": fsm.get("seed_exceptions", []) if isinstance(fsm, dict) else []}


def generate_code(case: dict, chunks: list[dict], fsm: dict, llm: CountingLLM, generator: dict) -> dict:
    messages = build_context(case["approved_specification"], case["user_prompt"], chunks, generator)
    messages[0]["content"] += "\n" + CODE_FSM_SECTION.format(fsm=json.dumps(fsm, indent=1, ensure_ascii=False)[:12000])
    raw, error = llm.json(messages)
    if raw is None:
        return {"status": "provider_error", "error": error}
    try:
        output = _parse_json(raw)
    except json.JSONDecodeError as exc:
        return {"status": "malformed_output", "raw_output": raw, "error": str(exc)}
    missing = REQUIRED - output.keys()
    contracts = output.get("contracts")
    if missing or not isinstance(contracts, list) or not contracts or not all(isinstance(c, dict) and isinstance(c.get("source_code"), str) for c in contracts):
        return {"status": "invalid_output", "raw_output": raw, "error": f"missing/invalid fields: {sorted(missing)}"}
    if any("import " in c["source_code"] for c in contracts):
        return {"status": "invalid_output", "raw_output": raw, "error": "generated source contains a prohibited import"}
    normalize_status(output)
    map_evidence_labels(output, chunks)
    return output


def run_case(case: dict, spec: dict, retriever, config: dict, llm: CountingLLM) -> tuple[dict, dict, dict]:
    generator, fsm_cfg = config["generator"], config["fsm"]
    if spec.get("use_retrieval", True):
        trace = retriever.retrieve(spec["mode"], case["user_prompt"], spec["top_k"])
    else:
        trace = {"mode": "none", "query": case["user_prompt"], "chunks": [], "latency_ms": {}}
    seed = seed_from_spec(case)
    design = design_fsm(case, seed, llm, int(fsm_cfg.get("fix_rounds", 1)))
    design_record = {"case_id": case["case_id"], "seed": seed, **design}
    if design["fsm"] is None:
        status = "provider_error" if any(i.startswith("provider_error") for i in design["issues"]) else "invalid_output"
        return trace, {"status": status, "error": "FSM design failed: " + "; ".join(design["issues"])}, design_record
    result = generate_code(case, trace["chunks"], design["fsm"], llm, generator)
    if result.get("status") in {"provider_error", "malformed_output", "invalid_output"}:
        return trace, result, design_record
    requirements = [str(x) for x in case["must_have_requirements"]]
    original = result["contracts"][0]["source_code"]
    result["original_source_code"] = original
    repaired = compile_and_repair(original, requirements, llm.repair, max_rounds=int(generator.get("repair_rounds", 2)))
    result["repair"] = {k: repaired[k] for k in ("compiled", "repair_rounds", "autofixed", "log")}
    final = repaired["source_code"]
    if repaired["compiled"]:
        conformed = fsm_conformance_repair(final, design["fsm"], requirements, llm.repair, int(fsm_cfg.get("conformance_rounds", 2)))
        result["fsm_repair"] = {k: conformed[k] for k in ("issues_before", "issues_after", "remaining", "log")}
        final = conformed["source_code"]
        if int(generator.get("security_rounds", 0)) > 0:
            secured = security_repair(final, requirements, llm.repair, max_rounds=int(generator["security_rounds"]))
            result["security_repair"] = {k: secured[k] for k in ("high_before", "high_after", "log")}
            final = secured["source_code"]
    result["contracts"][0]["source_code"] = final
    result["fsm"] = {"issues_after_design": len(design["issues"]), "seed_exceptions": design.get("seed_exceptions", [])}
    return trace, result, design_record


def _read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()] if path.exists() else []


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="configs/fsm_experiment.yaml")
    parser.add_argument("--retrieval-config", default="configs/retrieval.yaml")
    parser.add_argument("--experiment", choices=["E4F", "E4F_norag"], default="E4F")
    parser.add_argument("--cases", default="data/evaluation/dataset_cases.jsonl")
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--max-calls", type=int, default=0, help="Stop before starting a case once this many LLM calls were made (0 = no cap).")
    args = parser.parse_args()
    config = load_yaml(args.config)
    spec = config["experiments"][args.experiment]
    out = ROOT / "artifacts" / "experiments" / args.run_id
    protected = {"E1_hard20_v7", "E2_hard20_v7", "E3_hard20_v9", "E3_hard20_v10", "E3_hard20_v11"}
    if args.run_id in protected or args.run_id.startswith(("E1_", "E2_", "E3_")):
        raise SystemExit("Refusing: FSM runs must use a new E4F* run id so existing results are never touched.")
    paths = {n: out / n for n in ("retrieval_traces.jsonl", "raw_model_outputs.jsonl", "cases.jsonl", "case_errors.jsonl", "fsm_designs.jsonl")}
    previous = {}
    if out.exists():
        if not args.resume:
            raise FileExistsError(f"{out} exists; use --resume or a new --run-id.")
        if config != json.loads((out / "config_snapshot.json").read_text(encoding="utf-8")):
            raise RuntimeError("Config changed since this run started; use a new --run-id.")
        traces = {t["case_id"]: t for t in _read_jsonl(paths["retrieval_traces.jsonl"])}
        designs = {d["case_id"]: d for d in _read_jsonl(paths["fsm_designs.jsonl"])}
        for item in _read_jsonl(paths["raw_model_outputs.jsonl"]):
            if item["result"].get("status") not in FAILED:
                previous[item["case_id"]] = (traces.get(item["case_id"], {}), item["result"], designs.get(item["case_id"], {}))
        print(f"[resume] keeping {len(previous)} finished case(s)", flush=True)
    else:
        out.mkdir(parents=True)
        write_json(out / "config_snapshot.json", config)
    from solidity_rag.retrieval import Retriever
    retriever = Retriever(args.retrieval_config) if spec.get("use_retrieval", True) else None
    llm = CountingLLM(config["generator"])
    records, quota = [], False

    def checkpoint():
        paths["retrieval_traces.jsonl"].write_text("".join(json.dumps({"case_id": r["case"]["case_id"], **{k: v for k, v in r["trace"].items() if k != "case_id"}}, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
        paths["raw_model_outputs.jsonl"].write_text("".join(json.dumps({"case_id": r["case"]["case_id"], "result": r["result"]}, ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
        paths["cases.jsonl"].write_text("".join(json.dumps(r["case"], ensure_ascii=False) + "\n" for r in records), encoding="utf-8")
        paths["fsm_designs.jsonl"].write_text("".join(json.dumps(r["design"], ensure_ascii=False) + "\n" for r in records if r["design"]), encoding="utf-8")
        paths["case_errors.jsonl"].write_text("".join(json.dumps({"case_id": r["case"]["case_id"], "error": r["result"].get("error")}, ensure_ascii=False) + "\n" for r in records if r["result"].get("status") in FAILED), encoding="utf-8")

    for number, line in enumerate(Path(args.cases).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        case = json.loads(line)
        cid = case["case_id"]
        if cid in previous:
            trace, result, design = previous[cid]
            records.append({"case": case, "trace": trace, "result": result, "design": design})
            print(f"[{number}] {cid}: kept", flush=True)
            continue
        if quota or (args.max_calls and llm.calls >= args.max_calls):
            reason = "DAILY_QUOTA" if quota else "MAX_CALLS"
            records.append({"case": case, "trace": {"chunks": []}, "result": {"status": "quota_interrupted", "error": f"{reason}: not attempted; --resume later"}, "design": {}})
            continue
        before = llm.calls
        try:
            print(f"[{number}] {cid} ({args.experiment})", flush=True)
            trace, result, design = run_case(case, spec, retriever, config, llm)
        except Quota as exc:
            quota = True
            trace, result, design = {"chunks": []}, {"status": "quota_interrupted", "error": str(exc)[:500]}, {}
            print(f"[{number}] daily quota hit; remaining cases left for --resume", flush=True)
        except Exception as exc:  # recorded, run continues
            trace, result, design = {"chunks": []}, {"status": "runner_error", "error": f"{type(exc).__name__}: {exc}"}, {}
            print(f"[{number}] runner error: {exc}", flush=True)
        result["llm_calls"] = llm.calls - before
        compiled = (result.get("repair") or {}).get("compiled")
        fsm_r = result.get("fsm_repair") or {}
        print(f"[{number}] {cid}: status={result.get('status')} compiled={compiled} fsm_issues {fsm_r.get('issues_before')}->{fsm_r.get('issues_after')} calls={result['llm_calls']}", flush=True)
        records.append({"case": case, "trace": trace, "result": result, "design": design})
        checkpoint()
    checkpoint()
    failed = sum(r["result"].get("status") in FAILED for r in records)
    state = "COMPLETE" if not failed else ("PAUSED_QUOTA" if quota or args.max_calls else "COMPLETE_WITH_FAILURES")
    write_json(out / "run_status.json", {"state": state, "cases_total": len(records), "cases_failed": failed, "llm_calls_this_session": llm.calls})
    print(f"state={state} failed={failed} llm_calls_this_session={llm.calls}\n{out}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
