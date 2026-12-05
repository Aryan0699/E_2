"""Compile-and-repair with an intent guard.

Pipeline per generated contract:
  1. deterministic, behaviour-neutral fixes (pragma pin, hoist nested interfaces/libraries to file level)
  2. compile with the project-local solc 0.8.28
  3. on failure: ask the SAME generator LLM for a minimal fix (no extra model), at most `max_rounds`
  4. accept a repaired version only if the intent guard passes: every contract/function/modifier/event/
     error/struct/enum name from the original is still declared, and the number of checks
     (require/revert/assert) did not go down. Otherwise the original failure is kept.
A contract that compiles but lost declarations or checks is never counted as a success.
"""
import re
import subprocess
import tempfile
import os
from pathlib import Path
from typing import Any, Callable

from .util import ROOT

# Project-local tool defaults (overridden by RAG_*_BIN). Windows binaries end in .exe and venvs keep them in Scripts/.
EXE = ".exe" if os.name == "nt" else ""
VENV_BIN = "Scripts" if os.name == "nt" else "bin"
SOLC = Path(os.environ["RAG_SOLC_BIN"]) if os.environ.get("RAG_SOLC_BIN") else ROOT / "tools" / "solc-0.8.28" / f"solc{EXE}"
PRAGMA = re.compile(r"pragma\s+solidity\s+[^;]*;")
_DECL = re.compile(r"\b(contract|interface|library|function|modifier|event|error|struct|enum)\s+([A-Za-z_]\w*)")
_CHECK = re.compile(r"\brequire\s*\(|\brevert\b|\bassert\s*\(")


def _code_mask(source: str) -> list[bool]:
    """True for characters that are code (not inside comments or string literals)."""
    mask, i, n = [True] * len(source), 0, len(source)
    while i < n:
        two = source[i:i + 2]
        if two == "//":
            end = source.find("\n", i); end = n if end == -1 else end
        elif two == "/*":
            end = source.find("*/", i + 2); end = n if end == -1 else end + 2
        elif source[i] in "\"'":
            quote, end = source[i], i + 1
            while end < n and source[end] != quote:
                end += 2 if source[end] == "\\" else 1
            end = min(end + 1, n)
        else:
            i += 1
            continue
        for k in range(i, end):
            mask[k] = False
        i = end
    return mask


def strip_comments_and_strings(source: str) -> str:
    mask = _code_mask(source)
    return "".join(ch if keep else " " for ch, keep in zip(source, mask))


def pin_pragma(source: str, version: str = "0.8.28") -> str:
    """Pin the compiler pragma (v7: `pragma solidity ^0.28.0;`). Version-only, behaviour-neutral."""
    if PRAGMA.search(source):
        return PRAGMA.sub(f"pragma solidity {version};", source, count=1)
    return f"pragma solidity {version};\n" + source


def hoist_nested_types(source: str) -> str:
    """Move interfaces/libraries declared inside a contract body to file level (v7: 3 compile failures).
    Pure relocation: the block text is unchanged, so behaviour is unchanged."""
    for _ in range(20):  # one block per pass
        code = strip_comments_and_strings(source)
        depth, found = 0, None
        for match in re.finditer(r"[{}]|\b(?:interface|library)\s+[A-Za-z_]\w*[^{;]*\{", code):
            token = match.group(0)
            if token == "{":
                depth += 1
            elif token == "}":
                depth -= 1
            else:
                if depth >= 1:
                    found = match
                    break
                depth += 1  # the declaration's own opening brace
        if not found:
            return source
        start, level, end = found.start(), 0, None
        for k in range(found.end() - 1, len(code)):
            if code[k] == "{":
                level += 1
            elif code[k] == "}":
                level -= 1
                if level == 0:
                    end = k + 1
                    break
        if end is None:
            return source
        block = source[start:end]
        source = source[:start] + source[end:]
        top = re.search(r"^\s*(?:abstract\s+)?(?:contract|library|interface)\s", strip_comments_and_strings(source), re.M)
        insert_at = top.start() if top else len(source)
        source = source[:insert_at] + "\n" + block.strip() + "\n\n" + source[insert_at:].lstrip("\n")
    return source


def autofix(source: str) -> str:
    return hoist_nested_types(pin_pragma(source))


def structure(source: str) -> dict[str, Any]:
    code = strip_comments_and_strings(source)
    return {"declarations": {f"{kind} {name}" for kind, name in _DECL.findall(code)},
            "checks": len(_CHECK.findall(code))}


def _by_kind(declarations: set[str]) -> dict[str, set[str]]:
    grouped: dict[str, set[str]] = {}
    for declaration in declarations:
        grouped.setdefault(declaration.split(" ", 1)[0], set()).add(declaration)
    return grouped


def intent_preserved(before: str, after: str) -> tuple[bool, str]:
    """Reject deletions, allow renames.

    v9: all 4 remaining compile failures were name clashes ("Identifier already declared",
    e.g. `error ReentrancyGuard` vs `contract ReentrancyGuard`) whose correct fix is a rename,
    which a strict name check rejects. A missing name is accepted only when a NEW name of the
    SAME kind replaces it (the per-kind count never drops). Checks must not decrease."""
    old, new = structure(before), structure(after)
    old_kinds, new_kinds = _by_kind(old["declarations"]), _by_kind(new["declarations"])
    deleted, renamed = [], []
    for kind, names in old_kinds.items():
        missing = sorted(names - new_kinds.get(kind, set()))
        added = sorted(new_kinds.get(kind, set()) - names)
        if len(added) >= len(missing):
            renamed += [f"{gone} -> {new_name.split(' ', 1)[1]}" for gone, new_name in zip(missing, added)]
        else:
            deleted += missing
    if deleted:
        return False, f"repair removed declarations: {deleted[:8]}"
    if new["checks"] < old["checks"]:
        return False, f"repair reduced checks {old['checks']} -> {new['checks']}"
    return True, "declarations and checks preserved" + (f"; renamed {renamed[:6]}" if renamed else "")


def compile_source(source: str, solc: Path = SOLC) -> tuple[bool, str]:
    if not solc.exists():
        return False, "project-local solc unavailable"
    with tempfile.TemporaryDirectory() as tmp:
        target = Path(tmp) / "Contract.sol"
        target.write_text(source, encoding="utf-8")
        completed = subprocess.run([str(solc), "--bin", "--overwrite", "--output-dir", str(Path(tmp) / "out"), str(target)],
                                   capture_output=True, text=True)
    errors = "\n".join(block for block in re.split(r"\n(?=\w+(?:Error|Warning)?:)", completed.stderr) if "Error" in block[:40])
    return completed.returncode == 0, (errors or completed.stderr)[-3000:]


def compile_and_repair(source: str, requirements: list[str], repair: Callable[[str, str, list[str]], tuple[str | None, str]],
                       max_rounds: int = 2, compiler: Callable[[str], tuple[bool, str]] | None = None,
                       fix: Callable[[str], str] | None = None) -> dict[str, Any]:
    """Returns the final source plus a full audit log. The original model output is kept in the log.
    `compiler`/`fix` default to the experiment's solc 0.8.28 + pragma pin (the service passes OZ-aware ones)."""
    compile_source_fn = compiler or compile_source
    autofix_fn = fix or autofix
    log: list[dict[str, Any]] = []
    fixed = autofix_fn(source)
    if fixed != source:
        ok, note = intent_preserved(source, fixed)
        log.append({"step": "autofix", "intent_guard": note})
        if not ok:  # should never happen (relocation/pragma only); be safe
            fixed = source
    current = fixed
    compiled, errors = compile_source_fn(current)
    log.append({"step": "compile", "ok": compiled, "errors": "" if compiled else errors[:1500]})
    rounds = 0
    while not compiled and rounds < max_rounds:
        rounds += 1
        candidate, note = repair(current, errors, requirements)
        if candidate is None:
            log.append({"step": f"repair_{rounds}", "accepted": False, "reason": note})
            break
        candidate = autofix_fn(candidate)
        ok, guard = intent_preserved(source, candidate)  # always compare with the ORIGINAL output
        if not ok:
            log.append({"step": f"repair_{rounds}", "accepted": False, "reason": guard})
            break
        cand_ok, cand_errors = compile_source_fn(candidate)
        log.append({"step": f"repair_{rounds}", "accepted": True, "intent_guard": guard, "compile_ok": cand_ok,
                    "errors": "" if cand_ok else cand_errors[:1500]})
        current, compiled, errors = candidate, cand_ok, cand_errors
    return {"source_code": current, "compiled": compiled, "repair_rounds": rounds,
            "autofixed": fixed != source, "log": log}


SLITHER = Path(os.environ["RAG_SLITHER_BIN"]) if os.environ.get("RAG_SLITHER_BIN") else ROOT / "tools" / "slither-env" / VENV_BIN / f"slither{EXE}"


def high_findings(source: str, slither: Path = SLITHER, solc: Path = SOLC) -> list[dict[str, str]] | None:
    """Slither High-impact findings for a compiling source; None if Slither is unavailable or failed."""
    import json
    if not slither.exists() or not solc.exists():
        return None
    # crytic-compile mangles absolute paths outside the working tree on Windows
    # ("Users:\\...\\Temp\\..."), so the scratch dir lives inside the project and is passed relative.
    scratch_root = ROOT / "artifacts" / "tmp_slither"
    scratch_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch_root) as tmp:
        target, report = Path(tmp) / "Contract.sol", Path(tmp) / "slither.json"
        target.write_text(source, encoding="utf-8")
        subprocess.run([str(slither), str(target.relative_to(ROOT)), "--solc", str(solc), "--json", str(report)],
                       capture_output=True, text=True, cwd=ROOT)
        if not report.exists():
            return None
        detectors = (json.loads(report.read_text(encoding="utf-8")).get("results") or {}).get("detectors", [])
    return [{"check": d["check"], "description": " ".join(d.get("description", "").split())[:400]}
            for d in detectors if d.get("impact") == "High"]


def security_repair(source: str, requirements: list[str], repair: Callable[[str, str, list[str]], tuple[str | None, str]],
                    max_rounds: int = 1, finder: Callable[[str], list[dict[str, str]] | None] | None = None,
                    compiler: Callable[[str], tuple[bool, str]] | None = None, fix: Callable[[str], str] | None = None) -> dict[str, Any]:
    """Fix Slither High findings with the same LLM (no extra model). A candidate is accepted only if it
    passes the intent guard (vs. this compiled source), still compiles, and strictly reduces High findings.
    Otherwise the compiled source is kept unchanged. No LLM call is made when there are no High findings."""
    log: list[dict[str, Any]] = []
    find = finder or high_findings
    compile_source_fn = compiler or compile_source
    autofix_fn = fix or autofix
    current, findings = source, find(source)
    if findings is None:
        return {"source_code": source, "high_before": None, "high_after": None,
                "log": [{"step": "slither", "error": "Slither unavailable or produced no report"}]}
    before = len(findings)
    for round_number in range(1, max_rounds + 1):
        if not findings:
            break
        problems = "Slither findings (fix only these; keep all behaviour):\n" + \
                   "\n".join(f"- {f['check']}: {f['description']}" for f in findings)
        candidate, note = repair(current, problems, requirements)
        if candidate is None:
            log.append({"step": f"security_{round_number}", "accepted": False, "reason": note})
            break
        candidate = autofix_fn(candidate)
        ok, guard = intent_preserved(source, candidate)
        compiled = compile_source_fn(candidate)[0] if ok else False
        new_findings = find(candidate) if compiled else None
        better = new_findings is not None and len(new_findings) < len(findings)
        accepted = ok and compiled and better
        log.append({"step": f"security_{round_number}", "accepted": accepted, "intent_guard": guard, "compile_ok": compiled,
                    "high_before": len(findings), "high_after": None if new_findings is None else len(new_findings),
                    **({} if accepted else {"reason": guard if not ok else ("does not compile" if not compiled else "High findings not reduced")})})
        if not accepted:
            break
        current, findings = candidate, new_findings
    return {"source_code": current, "high_before": before, "high_after": len(findings), "log": log}


def slither_findings(source: str, impacts: tuple[str, ...] = ("High", "Medium"), remaps: list[str] | None = None,
                     include_path: Path | None = None, slither: Path = SLITHER, solc: Path = SOLC) -> list[dict[str, str]] | None:
    """Slither findings of the given impacts (default High AND Medium); None if Slither could not run."""
    import json
    if not slither.exists() or not solc.exists():
        return None
    scratch_root = ROOT / "artifacts" / "tmp_slither"
    scratch_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch_root) as tmp:
        target, report = Path(tmp) / "Contract.sol", Path(tmp) / "slither.json"
        target.write_text(source, encoding="utf-8")
        args = [str(slither), str(target.relative_to(ROOT)), "--solc", str(solc), "--json", str(report)]
        if remaps:
            args += ["--solc-remaps", " ".join(remaps)]
        if include_path:
            args += ["--solc-args", f"--include-path {include_path} --base-path ."]
        subprocess.run(args, capture_output=True, text=True, cwd=ROOT)
        if not report.exists():
            return None
        detectors = (json.loads(report.read_text(encoding="utf-8")).get("results") or {}).get("detectors", [])
    def in_generated_source(detector: dict[str, Any]) -> bool:
        # Findings located only in imported OpenZeppelin code (e.g. Math.mulDiv) are not the generated
        # contract's fault and cannot be repaired by the LLM; keep a finding if any element is in Contract.sol.
        files = [(e.get("source_mapping") or {}).get("filename_relative", "") for e in detector.get("elements", [])]
        files = [f for f in files if f]
        return not files or any(Path(f).name == "Contract.sol" for f in files)

    return [{"check": d["check"], "impact": d.get("impact", ""), "description": " ".join(d.get("description", "").split())[:400]}
            for d in detectors if d.get("impact") in impacts and in_generated_source(d)]
