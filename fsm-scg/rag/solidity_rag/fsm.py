"""FSM-guided generation (after arXiv:2505.08542, FSM-SCG* -- no fine-tuning), as a SEPARATE add-on.

Nothing in the existing pipeline is modified; this module only imports from it.

Phases:
  1. seed_from_spec      -- deterministic parse of the spec's state_machine / actors_and_permissions /
                            invariants into a skeleton FSM (no LLM)
  2. FSM_PROMPT           -- the generator LLM completes the FSM (functions, roles, guards, value flow)
  3. check_fsm            -- deterministic format/graph/coverage checks (+ <= N LLM fix rounds)
  4. code generation      -- the RAG prompt plus the checked FSM as the authoritative design
  5. check_conformance /  -- deterministic code-vs-FSM checks; issues go to the same LLM for a minimal fix,
     fsm_conformance_repair  accepted only if intent guard passes, it compiles and issues strictly drop
Models used: the embedding model (retrieval, unchanged) and the final generator LLM. Nothing else.
"""
import json
import re
from collections import deque
from typing import Any, Callable

from .repair import compile_source, intent_preserved, strip_comments_and_strings, autofix

# ----------------------------------------------------------------------------------------------- phase 1

_NEGATIVE = re.compile(r"\b(no|not|cannot|never|only if)\b", re.I)
_FUNDS = re.compile(r"\b(fund|funds|deposit|withdraw|pay|payout|transfer|escrow|claim|release|refund|collect|charge|"
                    r"borrow|repay|liquidat\w*|vest\w*|distribut\w*|royalt\w*|premium|treasury|asset|token|eth)\b", re.I)


def _norm(name: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", name.upper())


def _states_in(token: str) -> list[str]:
    token = re.sub(r"\(.*?\)", "", token)
    return [s.strip() for s in re.split(r"/|\bor\b", token) if s.strip()]


def parse_state_machine(text: str) -> tuple[list[dict[str, Any]], list[str]]:
    """'Vault ACTIVE>PAUSED>ACTIVE; request NONE>PENDING>CANCELLED or EXECUTED; terminal states immutable.'
    -> machines [{label, states, initial, transitions:[[a,b]], sinks}], notes [free-text segments]."""
    machines, notes = [], []
    for segment in [s.strip(" .") for s in text.split(";") if s.strip(" .")]:
        if ">" not in segment:
            notes.append(segment)
            continue
        first = re.search(r"[A-Z][A-Z_]{1,}", segment)
        label = segment[:first.start()].strip().rstrip(">").strip() if first else ""
        body = segment[first.start():] if first else segment
        chain = [_states_in(part) for part in body.split(">")]
        # lowercase alias such as "pending>DISPUTED" refers to a state of the previous machine
        if machines and label and not label[0].isupper() and len(label.split()) == 1 and chain:
            alias = [s for s in machines[-1]["states"] if label.lower() in s.lower()]
            if alias:
                chain = [[alias[0]]] + chain
                label = machines[-1]["label"]
        chain = [[s for s in group if re.fullmatch(r"[A-Z][A-Z0-9_]*", s)] for group in chain]
        chain = [group for group in chain if group]
        if len(chain) < 2:
            notes.append(segment)
            continue
        transitions = [[a, b] for left, right in zip(chain, chain[1:]) for a in left for b in right if a != b]
        target = next((m for m in machines if m["label"] == label and label), None)
        if target is None and not label:  # unlabeled continuation of an earlier machine (shares a state)
            chain_states = {s for group in chain for s in group}
            target = next((m for m in machines if chain_states & set(m["states"])), None)
        if target is None:
            target = {"label": label or f"machine{len(machines) + 1}", "states": [], "initial": chain[0][0], "transitions": []}
            machines.append(target)
        for group in chain:
            for state in group:
                if state not in target["states"]:
                    target["states"].append(state)
        for transition in transitions:
            if transition not in target["transitions"]:
                target["transitions"].append(transition)
    for machine in machines:
        outgoing = {a for a, _ in machine["transitions"]}
        machine["sinks"] = [s for s in machine["states"] if s not in outgoing]
    return machines, notes


def parse_actors(text: str) -> list[dict[str, Any]]:
    actors = []
    for segment in [s.strip(" .") for s in text.split(";") if s.strip(" .")]:
        if ":" in segment and not _NEGATIVE.search(segment.split(":", 1)[0]):
            role, actions = segment.split(":", 1)
            actors.append({"role": role.strip(), "actions": actions.strip(), "negative": bool(_NEGATIVE.search(actions))})
        else:
            actors.append({"role": segment.split()[0], "actions": segment, "negative": True})
    return actors


def parse_invariants(spec: dict[str, Any], expected: list[str]) -> list[str]:
    items = [s.strip(" .") for s in str(spec.get("invariants", "")).split(";")] + [str(x).strip(" .") for x in expected]
    seen, out = set(), []
    for item in items:
        if item and item.lower() not in seen:
            seen.add(item.lower()); out.append(item)
    return out


def seed_from_spec(case: dict[str, Any]) -> dict[str, Any]:
    spec = case["approved_specification"]
    machines, notes = parse_state_machine(str(spec.get("state_machine", "")))
    return {"machines": machines, "state_machine_notes": notes,
            "actors": parse_actors(str(spec.get("actors_and_permissions", ""))),
            "invariants": parse_invariants(spec, case.get("expected_invariants", [])),
            "requirements": [str(x) for x in case.get("must_have_requirements", [])],
            "moves_funds": bool(_FUNDS.search(json.dumps(spec)))}


# ----------------------------------------------------------------------------------------------- phase 2

FSM_SCHEMA = """{
  "contract_name": "PascalCase",
  "machines": [{"name": "<enum name, PascalCase>", "states": ["UPPER_CASE", ...], "initial": "STATE",
                "terminal": ["STATE", ...], "per": "contract | <entity, e.g. milestone/request/proposal>"}],
  "roles": [{"name": "<role>", "assigned_by": "<constructor/function that sets it>"}],
  "variables": [{"name": "...", "type": "<solidity type>", "purpose": "..."}],
  "functions": [{"name": "camelCase", "role": "<role name | any>", "machine": "<machine name | none>",
                 "from": ["STATE", ...], "to": "STATE | null",
                 "guards": [{"condition": "<solidity-like boolean>", "invariant": "<exact invariant text it enforces | null>"}],
                 "effects": ["<state variable updates>"],
                 "value_flow": {"asset": "ETH | token | none", "direction": "in | out | none", "from": "...", "to": "...", "amount": "..."},
                 "emits": ["EventName"]}],
  "invariants": [{"text": "<exact invariant text>", "enforced_by": ["functionName", ...]}],
  "events": ["EventName(...)"],
  "seed_exceptions": [{"transition": "A>B", "reason": "<quote the specification text that contradicts this seed transition>"}]
}"""

FSM_PROMPT = """You are designing a Solidity smart contract as a finite state machine (FSM) BEFORE any code is written.
The approved specification is authoritative. Return JSON only, matching this schema exactly:
{schema}

Hard rules:
- Every machine, state and transition in the SEED below MUST appear with the same UPPER_CASE state names
  (you may add states/transitions the specification requires, never drop seed ones).
  The seed was parsed mechanically from "A>B/C>D" chains, so it can contain a cross-product transition the
  specification does not mean (e.g. a DEFEATED proposal being QUEUED). Only then, list it in "seed_exceptions"
  with the specification text that contradicts it; keep "seed_exceptions" empty otherwise.
- Every transition is realised by exactly one function: the function lists the source state(s) in "from" and the target in "to".
  Functions that do not change state use "to": null but still list the states they are allowed in.
- Every actor in the seed gets functions with that "role"; every negative permission ("cannot", "no authority") is enforced by NOT giving that role the function.
- Every invariant in the seed appears in "invariants" with at least one enforcing function, and that function has a guard naming it.
- Terminal states have no outgoing transitions.
- If the specification involves funds, every function that receives, holds or pays value declares a real value_flow (asset ETH or token).
  Recording an amount without moving it is NOT a value flow.
- Payouts are bounded by the entity's own escrow/entitlement; hashes/signatures bind chain id, this contract, and every field the spec says they bind.
- Use only names that are valid Solidity identifiers.

SEED (parsed deterministically from the specification):
{seed}

Approved specification:
{spec}

Original user request:
{request}"""

FSM_FIX_PROMPT = """The FSM below failed deterministic checks. Fix ONLY the listed problems, keep everything else, and return the
complete corrected FSM as JSON with the same schema.

Problems:
{issues}

SEED (must be covered):
{seed}

Current FSM:
{fsm}"""


# ----------------------------------------------------------------------------------------------- phase 3

def _role_key(text: str) -> str:
    return _norm(re.split(r"[/ ]", text.strip())[0])[:6]


def check_fsm(fsm: dict[str, Any], seed: dict[str, Any]) -> list[str]:
    """Deterministic format / graph / coverage checks. Returns a list of problems (empty = pass)."""
    issues: list[str] = []
    if not isinstance(fsm, dict):
        return ["FSM is not a JSON object"]
    raw_machines, raw_functions = fsm.get("machines"), fsm.get("functions")
    machines: list[Any] = raw_machines if isinstance(raw_machines, list) else []
    functions: list[Any] = raw_functions if isinstance(raw_functions, list) else []
    if not machines:
        issues.append("no machines declared")
    if not functions:
        issues.append("no functions declared")
    by_name = {}
    for machine in machines:
        name, states = str(machine.get("name", "")), [str(s) for s in machine.get("states", [])]
        by_name[name] = machine
        if machine.get("initial") not in states:
            issues.append(f"machine {name}: initial state {machine.get('initial')!r} not in its states")
        for terminal in machine.get("terminal", []) or []:
            if terminal not in states:
                issues.append(f"machine {name}: terminal state {terminal!r} not in its states")
    edges: dict[str, set[tuple[str, str]]] = {m: set() for m in by_name}
    for function in functions:
        fname, mname = function.get("name", "?"), function.get("machine")
        if mname in (None, "none", ""):
            continue
        machine = by_name.get(mname)
        if machine is None:
            issues.append(f"function {fname}: unknown machine {mname!r}")
            continue
        states = set(machine.get("states", []))
        sources = function.get("from") or []
        for source in sources:
            if source not in states:
                issues.append(f"function {fname}: from-state {source!r} not in machine {mname}")
        target = function.get("to")
        if target not in (None, "null", "") and target not in states:
            issues.append(f"function {fname}: to-state {target!r} not in machine {mname}")
        if target not in (None, "null", ""):
            for source in sources:
                edges[mname].add((source, target))
                if source in (machine.get("terminal") or []) and source != target:
                    issues.append(f"function {fname}: leaves terminal state {source} of {mname}")
    # graph: every state reachable from initial
    for mname, machine in by_name.items():
        reached, queue = {machine.get("initial")}, deque([machine.get("initial")])
        while queue:
            current = queue.popleft()
            for a, b in edges.get(mname, ()):
                if a == current and b not in reached:
                    reached.add(b); queue.append(b)
        unreachable = [s for s in machine.get("states", []) if s not in reached]
        if unreachable:
            issues.append(f"machine {mname}: states unreachable from {machine.get('initial')}: {unreachable}")
    # seed coverage
    all_states = {_norm(s): (m, s) for m, mach in by_name.items() for s in mach.get("states", [])}
    all_edges = {(_norm(a), _norm(b)) for es in edges.values() for a, b in es}
    for exception in fsm.get("seed_exceptions", []) or []:  # audited: reason recorded in the run output
        if isinstance(exception, dict) and str(exception.get("reason", "")).strip() and ">" in str(exception.get("transition", "")):
            a, b = str(exception["transition"]).split(">", 1)
            all_edges.add((_norm(a), _norm(b)))
    for seed_machine in seed["machines"]:
        missing_states = [s for s in seed_machine["states"] if _norm(s) not in all_states]
        if missing_states:
            issues.append(f"seed machine '{seed_machine['label']}': states missing {missing_states}")
        missing_edges = [f"{a}>{b}" for a, b in seed_machine["transitions"] if (_norm(a), _norm(b)) not in all_edges]
        if missing_edges:
            issues.append(f"seed machine '{seed_machine['label']}': transitions with no function {missing_edges}")
    roles = {_role_key(str(f.get("role", ""))) for f in functions}
    for actor in seed["actors"]:
        if not actor["negative"] and _role_key(actor["role"]) not in roles:
            issues.append(f"actor '{actor['role']}' ({actor['actions']}) has no function with that role")
    declared = {_norm(str(i.get("text", ""))): i for i in fsm.get("invariants", []) or [] if isinstance(i, dict)}
    names = {f.get("name") for f in functions}
    for invariant in seed["invariants"]:
        entry = declared.get(_norm(invariant))
        if entry is None:
            issues.append(f"invariant not mapped: '{invariant}'")
        elif not [n for n in entry.get("enforced_by", []) or [] if n in names]:
            issues.append(f"invariant '{invariant}' has no existing enforcing function")
    if seed["moves_funds"]:
        flows = [f for f in functions if str((f.get("value_flow") or {}).get("asset", "none")).lower() not in ("none", "")]
        if not flows:
            issues.append("specification involves funds but no function declares a real value_flow")
    return issues


# ----------------------------------------------------------------------------------------------- phase 4

CODE_FSM_SECTION = """
7. Finite state machine design (AUTHORITATIVE; checked against the specification)
{fsm}

Implementation rules for the FSM:
- Declare one enum per machine with EXACTLY these state names; per-entity machines live in the entity struct.
- Implement EVERY function in the FSM with EXACTLY its name. In each function, in this order:
  (1) check the current state is one of "from", (2) check msg.sender has the "role" (skip for role "any"),
  (3) check every guard, (4) apply effects, (5) set the state to "to" as the last state write, (6) move value, (7) emit.
- Never write a state and then revert in the same call (the write is rolled back, so that state becomes unreachable).
- Terminal states must reject every state-changing call.
- Every value_flow must really move ETH or tokens (call{{value:}}, transfer, transferFrom); never only record amounts.
- Every declared pause flag, limit, delay and staleness bound must be checked where it applies.
Add one extra JSON field "fsm_mapping": [{{"function": "...", "from": [...], "to": "...", "implemented": true|false}}]."""


# ----------------------------------------------------------------------------------------------- phase 5

def _functions(code: str) -> dict[str, tuple[str, str]]:
    """name -> (header, body) for every function/modifier in comment-stripped code (first body wins)."""
    out = {}
    for match in re.finditer(r"\b(function|modifier)\s+([A-Za-z_]\w*)\s*\(", code):
        start = match.end()
        brace = code.find("{", start)
        semi = code.find(";", start)
        if brace == -1 or (semi != -1 and semi < brace):
            continue
        depth, end = 0, None
        for k in range(brace, len(code)):
            if code[k] == "{":
                depth += 1
            elif code[k] == "}":
                depth -= 1
                if depth == 0:
                    end = k + 1
                    break
        if end is None:
            continue
        key = ("modifier " if match.group(1) == "modifier" else "") + match.group(2)
        out.setdefault(key, (code[match.start():brace], code[brace:end]))
    return out


def check_conformance(source: str, fsm: dict[str, Any]) -> list[str]:
    code = strip_comments_and_strings(source)
    functions = _functions(code)
    modifiers = {k.split(" ", 1)[1]: v for k, v in functions.items() if k.startswith("modifier ")}
    issues = []
    enums = {m.group(1): {s.strip() for s in m.group(2).split(",")} for m in re.finditer(r"\benum\s+(\w+)\s*\{([^}]*)\}", code)}
    all_enum_states = set().union(*enums.values()) if enums else set()
    for machine in fsm.get("machines", []) or []:
        missing = [s for s in machine.get("states", []) if s not in all_enum_states]
        if missing:
            issues.append(f"enum for machine {machine.get('name')} is missing states {missing}")
    for function in fsm.get("functions", []) or []:
        name = function.get("name")
        if name not in functions:
            issues.append(f"FSM function {name} is not implemented")
            continue
        header, body = functions[name]
        used_mods = [m for m in re.findall(r"\b([A-Za-z_]\w*)\s*(?:\(|\s|$)", header) if m in modifiers]
        scope = header + body + "".join(modifiers[m][1] for m in used_mods)
        sources, target = function.get("from") or [], function.get("to")
        if sources and target not in (None, "null", "") and not any(re.search(rf"\.\s*{re.escape(s)}\b", scope) for s in sources):
            issues.append(f"{name}: never checks its from-state(s) {sources}")
        if target not in (None, "null", "") and not re.search(rf"[^=!<>]=\s*\w+\s*\.\s*{re.escape(target)}\b", scope):
            issues.append(f"{name}: never sets state {target}")
        role = str(function.get("role", "any")).lower()
        if role not in ("any", "anyone", "public", "none", "") and "msg.sender" not in scope:
            issues.append(f"{name}: role '{function.get('role')}' is never checked (no msg.sender check)")
        flow = function.get("value_flow") or {}
        asset, direction = str(flow.get("asset", "none")).lower(), str(flow.get("direction", "none")).lower()
        if asset == "eth":
            needed = r"msg\.value" if direction == "in" else r"\.call\s*\{\s*value|\.transfer\s*\(|\.send\s*\("
            if not re.search(needed, scope):
                issues.append(f"{name}: declared ETH {direction}-flow but moves no ETH")
        elif asset == "token" and not re.search(r"\b(safeT|t)ransfer(From)?\s*\(", scope):
            issues.append(f"{name}: declared token flow but calls no transfer/transferFrom")
        for match in re.finditer(r"[^=!<>]=\s*\w+\s*\.\s*[A-Z][A-Z0-9_]*\s*;\s*(revert\b|require\s*\(\s*false)", body):
            issues.append(f"{name}: writes a state and then reverts (the write is rolled back)")
            break
    return issues


def fsm_conformance_repair(source: str, fsm: dict[str, Any], requirements: list[str],
                           repair: Callable[[str, str, list[str]], tuple[str | None, str]], max_rounds: int = 2) -> dict[str, Any]:
    """Same LLM, minimal fix. A candidate is accepted only if: intent guard passes vs. this compiled source,
    it still compiles, and the number of conformance issues strictly drops."""
    current, issues, log = source, check_conformance(source, fsm), []
    before = len(issues)
    for round_number in range(1, max_rounds + 1):
        if not issues:
            break
        problems = ("FSM conformance problems (the contract must implement this FSM; fix only these):\n" +
                    "\n".join(f"- {i}" for i in issues[:25]) + "\n\nFSM:\n" + json.dumps(fsm, ensure_ascii=False)[:9000])
        candidate, note = repair(current, problems, requirements)
        if candidate is None:
            log.append({"step": f"fsm_{round_number}", "accepted": False, "reason": note})
            break
        candidate = autofix(candidate)
        ok, guard = intent_preserved(source, candidate)
        compiled = compile_source(candidate)[0] if ok else False
        new_issues = check_conformance(candidate, fsm) if compiled else None
        accepted = bool(ok and compiled and new_issues is not None and len(new_issues) < len(issues))
        log.append({"step": f"fsm_{round_number}", "accepted": accepted, "intent_guard": guard, "compile_ok": compiled,
                    "issues_before": len(issues), "issues_after": None if new_issues is None else len(new_issues)})
        if not accepted or new_issues is None:
            break
        current, issues = candidate, new_issues
    return {"source_code": current, "issues_before": before, "issues_after": len(issues), "remaining": issues, "log": log}
