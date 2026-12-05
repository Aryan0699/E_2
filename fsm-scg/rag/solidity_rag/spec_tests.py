"""Tests for a generated contract, from the user's request -- never from its source code.

1. Template tests (code, no LLM) from the extracted structure + fixtures:
   permissions (the right role succeeds, every other role reverts, with the SAME setup -- a negative only counts when
   its positive twin passes), forbidden actions, order rules, ETH value flows, ownership, and a stranger fuzz test
   (a stranger never gains ETH).
2. Blind behaviour tests: a FRESH session of the same LLM sees only the user's request, the extracted structure and
   the ABI (not the source) and writes tests of what the user wanted.
3. Mutation check: remove one check at a time (require/revert/only* modifier); a mutant that survives every test
   marks the requirements mapped to that function as untested.
"""
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable

from .oz import OZ_NODE_MODULES
from .repair import EXE, SOLC, strip_comments_and_strings
from .util import ROOT

FORGE = Path(os.environ["RAG_FORGE_BIN"]) if os.environ.get("RAG_FORGE_BIN") else Path(
    shutil.which("forge") or ROOT / "tools" / "foundry" / f"forge{EXE}")
FORGE_STD = Path(__file__).resolve().parent / "foundry"  # our own self-contained Test.sol
ROLE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,30}$")


def _ident(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", text)[:40] or "x"


def _words(text: str) -> str:
    """An identifier as plain words: 'withdraw_after_deadline' -> 'withdraw after deadline'."""
    return re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", str(text)).replace("_", " ").strip().lower() or str(text)


def _sig(fn: dict) -> str:
    return f"{fn['name']}({','.join(i['type'] for i in fn.get('inputs', []))})"


def _lit(value: Any, abi_type: str, roles: dict[str, str]) -> str:
    """A Solidity expression for one fixture argument."""
    if abi_type == "address":
        name = str(value)
        if re.fullmatch(r"0x[0-9a-fA-F]{40}", name):
            return f"address({name})"
        return roles.get(name.lower(), "stranger")
    if abi_type.startswith(("uint", "int")):
        text = str(value).replace(",", "")
        return text if re.fullmatch(r"-?\d{1,70}", text) else "1"
    if abi_type == "bool":
        return "true" if value in (True, "true", 1, "1") else "false"
    if abi_type == "string":
        return json.dumps(str(value))
    if abi_type.startswith("bytes"):
        return f"{abi_type}(0)" if abi_type != "bytes" else '""'
    raise ValueError(f"unsupported argument type {abi_type}")


# -- shapes --------------------------------------------------------------------------------------------------
# Everything below this point reads model-written JSON (the extracted structure, the test fixtures, the blind
# tests). The prompts ask for exact shapes, but a model is free to answer with another one -- an action given as
# {"action":"contribute","as":"backer"} where a plain "contribute" was asked for, a single object where a list was
# asked for, a number where a name was asked for. None of that may reach the builders below: an unhashable dict
# used as a dict key or set member is a TypeError, which fails the whole job with an internal error instead of
# producing a contract. So every such value is coerced here, once, and whatever cannot be coerced is dropped.

_NAME_KEYS = ("action", "name", "id", "function", "step", "ref", "value")


def _name(value: Any) -> str:
    """An action/role/identifier reference as a plain string; "" when there is no usable name."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        for key in _NAME_KEYS:
            inner = value.get(key)
            if isinstance(inner, str) and inner.strip():
                return inner.strip()
        return ""
    if isinstance(value, (list, tuple)) and len(value) == 1:
        return _name(value[0])
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (int, float)):
        return str(value)
    return ""


def _as_list(value: Any) -> list:
    """Anything given where a list was asked for, as a list. A dict's values, a scalar wrapped, None empty."""
    if value is None:
        return []
    if isinstance(value, dict):
        return list(value.values())
    if isinstance(value, (list, tuple, set)):
        return list(value)
    return [value]


def _names(value: Any) -> list[str]:
    """A list of action/role names, in order, without the ones that carry no name."""
    # A lone object naming one action ({"action":"contribute","as":"backer"}) is that one action, not its values.
    items = [value] if isinstance(value, dict) and _name(value) else _as_list(value)
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        name = _name(item)
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def _dicts(value: Any) -> list[dict]:
    return [item for item in _as_list(value) if isinstance(item, dict)]


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _normalize_extracted(extracted: Any) -> dict:
    """The extracted structure with every field the test builder reads forced to its documented shape.

    Keys this module does not read are passed through untouched, so callers that share the dict keep them.
    """
    source = extracted if isinstance(extracted, dict) else {}
    actors = []
    for actor in _dicts(source.get("actors")):
        role = _name(actor.get("role"))
        if not ROLE_RE.match(role):
            continue
        actors.append({"role": role.lower(), "quote": _text(actor.get("quote")),
                       "can": _names(actor.get("can")), "only": _names(actor.get("only")),
                       "cannot": _names(actor.get("cannot"))})
    order_rules = [{"action": _name(rule.get("action")), "only_after": _name(rule.get("only_after")),
                    "quote": _text(rule.get("quote"))} for rule in _dicts(source.get("order_rules"))]
    value_flows = [{"action": _name(flow.get("action")), "asset": _name(flow.get("asset")),
                    "direction": _name(flow.get("direction")), "quote": _text(flow.get("quote"))}
                   for flow in _dicts(source.get("value_flows"))]
    requirements = [{**req, "id": _name(req.get("id")), "quote": _text(req.get("quote"))}
                    for req in _dicts(source.get("requirements"))]
    return {**source, "actors": actors,
            "order_rules": [r for r in order_rules if r["action"] and r["only_after"]],
            "value_flows": [f for f in value_flows if f["action"]],
            "requirements": [r for r in requirements if r["id"]]}


class Suite:
    """Builds the test file for one contract."""

    def __init__(self, contract_name: str, abi: list[dict], extracted: dict, fixtures: list[dict]):
        self.name = contract_name
        self.fns = {f["name"]: f for f in abi if isinstance(f, dict) and f.get("type") == "function" and isinstance(f.get("name"), str)}
        # receive()/fallback(): a fixture may target them; they take no arguments and are called with raw calldata.
        self.special = {f["type"] for f in abi if f.get("type") in ("receive", "fallback")}
        self.extracted = _normalize_extracted(extracted)
        self.fixtures = {f["action"]: f for f in fixtures if isinstance(f, dict) and f.get("action")}
        
        roles = {a["role"] for a in self.extracted["actors"]}
        roles |= {"owner", "stranger"}
        self.roles = {r: r for r in sorted(roles)}
        # Fixtures are checked against the ABI here, so every fixture that survives can be called: _call never fails
        # and no test is built on one that cannot run. Unusable ones are listed for the report instead of ending the job.
        self.fixtures, self.dropped_fixtures = self._usable_fixtures(fixtures)
        self.tests: list[tuple[str, list[str], str]] = []  # (name, requirement ids, body)
        # test name -> one plain sentence saying what that test checks. Written into the test file as a comment and
        # reported to core, which shows it for every failed test instead of guessing a meaning from the test's name.
        self.intents: dict[str, str] = {}
        # LLM-written tests dropped because they check nothing (they would always "pass" and inflate the result).
        self.llm_dropped: list[str] = []

    # -- fixtures --------------------------------------------------------------------------------------------
    def _usable_fixtures(self, fixtures: Any) -> tuple[dict[str, dict], list[str]]:
        """Model-written fixtures, normalized and checked against the ABI.

        A fixture is kept only if it can actually be turned into a call: it names an action, it maps to a function
        the contract has, and its arguments match that function's inputs in count and type. The rest are dropped
        with a reason -- a fixture nobody can call would otherwise either crash the builder or produce a test that
        fails for the harness's reasons rather than the contract's.
        """
        kept: dict[str, dict] = {}
        dropped: list[dict] = []   # {action, reason}, the shape core's risk report reads
        for fixture in _dicts(fixtures):
            action = _name(fixture.get("action"))
            if not action:
                dropped.append({"action": "(unnamed)", "reason": "the fixture does not name an action"})
                continue
            if action in kept:
                dropped.append({"action": action, "reason": "defined more than once"})
                continue
            function = _name(fixture.get("function")) or action
            if function in self.special:
                # receive()/fallback(): no arguments, called with raw calldata (see _calldata).
                if _as_list(fixture.get("args")):
                    dropped.append({"action": action, "reason": f"{function}() takes no arguments"})
                    continue
                kept[action] = {**fixture, "action": action, "function": function, "args": [],
                                "as": _name(fixture.get("as")).lower(), "setup": _names(fixture.get("setup"))}
                continue
            fn = self.fns.get(function)
            if fn is None:
                dropped.append({"action": action, "reason": f"the contract has no function {function}"})
                continue
            args = _as_list(fixture.get("args"))
            inputs = fn.get("inputs", [])
            if len(args) != len(inputs):
                dropped.append({"action": action, "reason": f"{len(args)} arguments given for {_sig(fn)}"})
                continue
            try:
                [_lit(a, i["type"], self.roles) for a, i in zip(args, inputs)]
            except (ValueError, KeyError, TypeError) as error:
                dropped.append({"action": action, "reason": str(error)})
                continue
            kept[action] = {**fixture, "action": action, "function": function, "args": args,
                            "as": _name(fixture.get("as")).lower(), "setup": _names(fixture.get("setup"))}
        # A precondition pointing at a fixture that was dropped (or at nothing) cannot run either: forget it.
        for fixture in kept.values():
            fixture["setup"] = [pre for pre in fixture["setup"] if pre in kept and pre != fixture["action"]]
        return kept, dropped

    # -- calling a fixture -----------------------------------------------------------------------------------
    def fixture_problem(self, action: str) -> str | None:
        """Why this fixture cannot be turned into a call (the same checks `_call` raises on), or None if it can."""
        try:
            self._calldata(action)
        except ValueError as error:
            return str(error)
        return None

    def _calldata(self, action: str) -> str:
        fx = self.fixtures[action]
        target = fx.get("function", action)
        args = fx.get("args", [])
        if target in self.special:
            if args:
                raise ValueError(f"fixture {action}: {target}() takes no arguments")
            # Empty calldata reaches receive(); a non-matching selector reaches fallback().
            return '""' if target == "receive" else 'abi.encodeWithSignature("__fallback__()")'
        if target in self.fns:
            fn = self.fns[target]
            inputs = fn.get("inputs", [])
            if not isinstance(args, list) or len(args) != len(inputs):
                raise ValueError(f"fixture {action}: {len(args) if isinstance(args, list) else '?'} args for {_sig(fn)}")
            encoded = ", ".join([json.dumps(_sig(fn))] + [_lit(a, i["type"], self.roles) for a, i in zip(args, inputs)])
            return f"abi.encodeWithSignature({encoded})"
        raise ValueError(f"fixture {action} calls {target}, which is not in the ABI")

    def _call(self, action: str, as_role: str | None = None, expect: str = "ok", setup: bool = False) -> str:
        fx = self.fixtures[action]
        calldata = self._calldata(action)
        role = (as_role or fx.get("as") or "owner").lower()
        who = self.roles.get(role, "stranger")
        value = str(fx.get("value_wei", "0")).replace(",", "")
        value = value if re.fullmatch(r"\d{1,40}", value) else "0"
        # A precondition step is labelled SETUP: if it fails, the TEST is broken (harness), not the contract.
        assertion = {"ok": (f'assertTrue(ok, "SETUP: {action} as {role} failed");' if setup else f'assertTrue(ok, "{action} as {role} should succeed");'),
                     "revert": f'assertFalse(ok, "{action} as {role} should revert");'}[expect]
        warp = str(fx.get("warp_seconds", "0")).replace(",", "")
        warp_line = f"vm.warp(block.timestamp + {warp}); " if re.fullmatch(r"\d{1,12}", warp) and warp != "0" else ""
        return f"{{ {warp_line}vm.prank({who}); (bool ok,) = address(c).call{{value: {value}}}({calldata}); {assertion} }}"

    def _setup_chain(self, action: str, seen: set[str] | None = None) -> list[str]:
        seen = seen or set()
        out: list[str] = []
        for pre in self.fixtures.get(action, {}).get("setup", []) or []:
            if pre in seen or pre not in self.fixtures:
                continue
            seen.add(pre)
            out += self._setup_chain(pre, seen) + [pre]
        return out

    def _with_setup(self, action: str) -> list[str]:
        return [self._call(pre, setup=True) for pre in self._setup_chain(action)]

    def _reqs(self, quote: str) -> list[str]:
        return [r["id"] for r in self.extracted.get("requirements", []) if quote and (quote.lower() in r.get("quote", "").lower() or r.get("quote", "").lower() in quote.lower())]

    def add(self, name: str, reqs: list[str], lines: list[str], intent: str = "") -> None:
        test_name = self._put(f"test_{_ident(name)}", reqs, "\n        ".join(lines))
        if intent.strip() and test_name not in self.intents:
            self.intents[test_name] = " ".join(intent.split())[:300]

    def _put(self, name: str, reqs: list[str], body: str) -> str:
        """Every test goes through here, so the rendered file never declares a function twice (a compile error that
        would stop the WHOLE suite). E.g. three payees who each "only" may withdraw produce the same "a stranger cannot
        withdraw" test three times: an identical test is kept once with the requirement ids merged; a different test
        that happens to share a name gets a numeric suffix. Returns the name the test was stored under."""
        for index, (existing, existing_reqs, existing_body) in enumerate(self.tests):
            if existing == name and existing_body == body:
                self.tests[index] = (existing, sorted(set(existing_reqs) | set(reqs)), existing_body)
                return existing
        taken = {test[0] for test in self.tests}
        unique, n = name, 2
        while unique in taken:
            unique, n = f"{name}_{n}", n + 1
        self.tests.append((unique, list(reqs), body))
        return unique

    # -- templates -----------------------------------------------------------------------------------------
    def build_templates(self) -> None:
        if "owner" in self.fns:
            self.add("ownership", [], ['(bool ok, bytes memory out) = address(c).call(abi.encodeWithSignature("owner()"));',
                                       "assertTrue(ok);", "assertEq(abi.decode(out, (address)), owner);"],
                     "The contract is owned by the account that deployed it.")
        can = {}
        for actor in self.extracted.get("actors", []):
            for action in actor.get("can", []):
                can.setdefault(action, set()).add(str(actor["role"]).lower())
        for actor in self.extracted.get("actors", []):
            role = str(actor.get("role", "")).lower()
            reqs = self._reqs(actor.get("quote", ""))
            for action in actor.get("can", []):
                if action not in self.fixtures:
                    continue
                self.add(f"perm_{action}_{role}_succeeds", reqs, self._with_setup(action) + [self._call(action, role, "ok")],
                         f'A {_words(role)} can "{_words(action)}", as your request says they should.')
            # "X can do A" is not "ONLY X can do A": negatives only for actions the user made exclusive.
            for action in actor.get("only", []):
                if action not in self.fixtures:
                    continue
                for other in [r for r in self.roles if r not in can.get(action, set())]:
                    self.add(f"perm_{action}_{other}_reverts", reqs, self._with_setup(action) + [self._call(action, other, "revert")],
                             f'Only the allowed role can "{_words(action)}": a {_words(other)} is refused.')
            for action in actor.get("cannot", []):
                if action in self.fixtures and role in self.roles:
                    self.add(f"forbidden_{action}_{role}", reqs, self._with_setup(action) + [self._call(action, role, "revert")],
                             f'A {_words(role)} can never "{_words(action)}"; the contract must refuse it.')
        for rule in self.extracted.get("order_rules", []):
            action, after = rule.get("action"), rule.get("only_after")
            if action in self.fixtures and after in self._setup_chain(action):
                chain = self._setup_chain(action)
                before = chain[:chain.index(after)]
                self.add(f"order_{action}_before_{after}_reverts", self._reqs(rule.get("quote", "")),
                         [self._call(p, setup=True) for p in before] + [self._call(action, None, "revert")],
                         f'"{_words(action)}" is refused until "{_words(str(after))}" has happened first.')
        for flow in self.extracted.get("value_flows", []):
            action = flow.get("action")
            if flow.get("asset") != "ETH" or action not in self.fixtures:
                continue
            lines = self._with_setup(action) + ["uint256 beforeBal = address(c).balance;", self._call(action)]
            lines.append("assertGt(address(c).balance, beforeBal);" if flow.get("direction") == "in" else "assertLt(address(c).balance, beforeBal);")
            direction = "into" if flow.get("direction") == "in" else "out of"
            self.add(f"flow_{action}_{flow.get('direction')}", self._reqs(flow.get("quote", "")), lines,
                     f'"{_words(action)}" really moves ETH {direction} the contract.')
        # A stranger calling anything never ends up with more ETH (fuzzed numbers).
        for fn in self.fns.values():
            if fn.get("stateMutability") in ("view", "pure"):
                continue
            try:
                args = ", ".join([json.dumps(_sig(fn))] + [("amount" if i["type"].startswith("uint") else _lit(0, i["type"], self.roles)) for i in fn.get("inputs", [])])
            except ValueError:
                continue
            fuzz_name = self._put(f"testFuzz_stranger_{_ident(fn['name'])}", [],
                                  "uint256 amount = bound(seed, 0, 1e24);\n        uint256 beforeBal = stranger.balance;\n        "
                                  f"vm.prank(stranger); address(c).call(abi.encodeWithSignature({args}));\n        "
                                  "assertLe(stranger.balance, beforeBal);")
            self.intents.setdefault(fuzz_name, f'Someone with no role never gains ETH by calling "{_words(fn["name"])}" '
                                               "with any amount (tried with many random numbers).")
    def add_llm_tests(self, tests: list[dict]) -> None:
        for t in _dicts(tests):
            body = t.get("body") if isinstance(t.get("body"), str) else ""
            # Blind tests may only use the harness: no cheatcodes that rewrite state, no imports, no new contracts.
            if re.search(r"\b(vm\.(store|etch|deal|mockCall)|import|new\s+\w+|selfdestruct|assembly)\b", body.replace("vm.deal(", "VMDEAL(")):
                continue
            name = f"test_{_ident('llm_' + str(t.get('name', 'case')))}"  # same name add() gives it
            if not has_real_check(body):
                self.llm_dropped.append(name)
                continue
            # "checks" is the test author's own sentence saying what this test proves. It is what the user sees in the
            # report when the test fails, so fall back to the test name only when the model did not write one.
            intent = str(t.get("checks") or "").strip() or _words(str(t.get("name", "case")))
            self.add(f"llm_{t.get('name', 'case')}", [str(r) for r in t.get("requirement_ids", [])], [body], intent)

    def render(self) -> str:
        role_decls = "\n    ".join(f"address {r} = makeAddr(\"{r}\");" for r in self.roles if r != "owner")
        deals = "\n        ".join(f"vm.deal({r}, 100 ether);" for r in self.roles)
        def one(name: str, body: str) -> str:
            # The intent comment is part of the test file the user can read in "Show code".
            note = self.intents.get(name, "")
            header = f"// Checks: {note}\n    " if note else ""
            signature = f"{name}(uint256 seed)" if name.startswith("testFuzz") else f"{name}()"
            return f"{header}function {signature} public {{\n        {body}\n    }}"

        tests = "\n\n    ".join(one(name, body) for name, _, body in self.tests)
        return f"""// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {{Test}} from "forge-std/Test.sol";
import {{{self.name}}} from "../src/Rag.sol";

contract RagSpecTest is Test {{
    {self.name} c;
    address owner = makeAddr("owner");
    {role_decls}

    function setUp() public {{
        {deals}
        c = new {self.name}(owner);
    }}

    {tests}
}}
"""


def _project(workdir: Path, source: str, test_file: str, evm_version: str) -> None:
    if workdir.exists():
        shutil.rmtree(workdir)
    (workdir / "src").mkdir(parents=True)
    (workdir / "test").mkdir()
    (workdir / "src" / "Rag.sol").write_text(source, encoding="utf-8")
    (workdir / "test" / "Rag.t.sol").write_text(test_file, encoding="utf-8")
    oz = OZ_NODE_MODULES.as_posix()
    (workdir / "foundry.toml").write_text(
        f'[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\nlibs = []\noffline = true\nffi = false\n'
        f'fs_permissions = []\nsolc = "{SOLC.as_posix()}"\nevm_version = "{evm_version}"\n[fuzz]\nruns = 128\n', encoding="utf-8")
    (workdir / "remappings.txt").write_text(
        f"forge-std/={FORGE_STD.as_posix()}/\n@openzeppelin/contracts/={oz}/@openzeppelin/contracts/\n"
        f"@openzeppelin/contracts-upgradeable/={oz}/@openzeppelin/contracts-upgradeable/\n", encoding="utf-8")


def run_forge(workdir: Path, source: str, test_file: str, evm_version: str) -> dict[str, Any]:
    """Returns {"compiled": bool, "results": {test: bool}, "error": str}."""
    if not FORGE.exists():
        return {"compiled": False, "results": {}, "error": "forge unavailable"}
    _project(workdir, source, test_file, evm_version)
    done = subprocess.run([str(FORGE), "test", "--offline", "--json"], cwd=workdir, capture_output=True, text=True, timeout=600)
    start = done.stdout.find("{")
    if start < 0:
        return {"compiled": False, "results": {}, "error": (done.stderr or done.stdout)[-2000:]}
    results, reasons = {}, {}
    for suite in json.loads(done.stdout[start:]).values():
        for name, outcome in suite.get("test_results", {}).items():
            key = name.split("(")[0]
            results[key] = outcome.get("status") == "Success"
            if not results[key]:
                # Assertion message or revert reason: tells a broken SETUP step apart from a real failure.
                reasons[key] = " ".join(str(x) for x in (outcome.get("reason"), *(outcome.get("decoded_logs") or [])) if x)[:400]
    return {"compiled": True, "results": results, "reasons": reasons, "error": ""}


BLIND_SYSTEM = """You write Foundry test bodies that check a smart contract does what the USER asked. You have NOT seen the
source code: only the user's request, a structured reading of it and the contract's ABI. Fresh session.
The harness gives you: `c` (the contract, call it only through `address(c).call(abi.encodeWithSignature(...))` or
`c.<function>(...)`), role addresses (`owner`, `stranger`, and one variable per role name), each funded with 100 ether,
and forge-std (`vm.prank`, `vm.warp`, `assertEq`, `assertTrue`, ...). Each test body runs after setUp (fresh deploy).
Write 3-8 tests, each checking ONE requirement from the user's point of view (positive and negative behaviour),
using only functions in the ABI. No imports, no new contracts, no vm.store/etch/mockCall.
Lines "Clarification. Question: ... Answer (authoritative): ..." are the user's choices: test the option the Answer
chose (and, where it applies, that the rejected alternative does NOT happen).
Test setup rules (a broken setup must never look like a contract bug):
- Run every precondition first, in order (e.g. configure/fund/contribute before withdraw or refund), and check each
  one with assertTrue(ok, "SETUP: <what>"); the word SETUP marks it as a precondition, not the behaviour tested.
- Time rules: use vm.warp(block.timestamp + <seconds> + 1) to move PAST a deadline or time lock before testing
  what is allowed after it; test the before-deadline case without warping.
- Use DISTINCT addresses for distinct roles (owner = deployer, one variable per role, stranger); never reuse one
  address for two roles.
- For an expected revert, check the reason when the ABI shows a custom error: vm.expectRevert(<Error>.selector)
  before a direct call, or compare the returned revert data; otherwise assertFalse(ok, "<what should revert>").
- Values the user specified (goal, deadline, price, rate...) must already be set right after deployment: read them
  through view functions in a test and compare with the request.
Every test MUST carry "checks": ONE sentence, in plain words a non-expert understands, saying what this test proves
about the contract. It is shown to the user as the reason the check matters when the test fails, so:
- describe the BEHAVIOUR, not the code ("Only the owner can withdraw the funds after the deadline", NOT
  "calls withdraw() as owner and asserts ok");
- never name test helpers, cheatcodes or assertions in it;
- say what SHOULD happen, not what the test does.
Return JSON {"tests":[{"name":"snake_case","checks":"<one plain sentence>","requirement_ids":["R1"],
"body":"<solidity statements>"}]}"""


# A check on the behaviour (not a SETUP precondition): an assertion or an expected revert.
_CHECK = re.compile(r"\b(assert\w*\s*\(|vm\.expectRevert\s*\()")
# Checks that can never fail: assertTrue(true), assertFalse(false), assertEq(1, 1)...
_TRIVIAL = re.compile(r"^(assertTrue\s*\(\s*true\b|assertFalse\s*\(\s*false\b|assert(?:Eq|Ge|Le)\s*\(\s*([\w.]+)\s*,\s*\2\s*[,)])")


def _checks(body: str) -> list[tuple[int, str]]:
    """(position, statement) of every check in a test body, with its whole statement up to the semicolon."""
    out = []
    for m in _CHECK.finditer(body):
        end = body.find(";", m.start())
        out.append((m.start(), body[m.start(): end if end >= 0 else len(body)]))
    return out


def has_real_check(body: str) -> bool:
    """An LLM-written test counts only if it checks something about the contract that could fail."""
    return any("SETUP:" not in stmt and not _TRIVIAL.match(stmt.strip()) for _, stmt in _checks(body))


def is_setup_failure(name: str, reason: str, body: str) -> bool:
    """
    A failure is the TEST's fault (not the contract's) only if a precondition labelled SETUP failed BEFORE the test's
    real check. Our own templates label SETUP themselves. For LLM-written tests the label is not trusted on its own:
    the failing SETUP step must be found in the body with a real (non-SETUP) check after it. Otherwise it stays a
    real contract failure (fail closed), so an LLM cannot hide a bug by labelling the behaviour check SETUP.
    """
    if "SETUP:" not in reason:
        return False
    if not name.startswith("test_llm_"):
        return True
    label = reason[reason.index("SETUP:"):].split('"')[0].strip()[:80]
    at = body.find(label) if label else -1
    if at < 0:
        return False
    return any(pos > at and "SETUP:" not in stmt and not _TRIVIAL.match(stmt.strip()) for pos, stmt in _checks(body))


def blind_tests(chat: Callable[[str, str], dict], request_text: str, extracted: dict, abi: list[dict], roles: list[str]) -> list[dict]:
    """Fresh LLM session: tests from the user's words + ABI only (never the source)."""
    abi_lines = [f"{_sig(f)} {f.get('stateMutability', '')} returns ({','.join(o['type'] for o in f.get('outputs', []))})"
                 for f in abi if f.get("type") == "function"]
    user = (f"User request:\n{request_text}\n\nStructured reading:\n{json.dumps(extracted)[:6000]}\n\n"
            f"Role address variables: {', '.join(roles)}\n\nABI:\n" + "\n".join(abi_lines))
    out = chat(BLIND_SYSTEM, user)
    tests = out.get("tests", []) if isinstance(out, dict) else []
    return [t for t in tests if isinstance(t, dict) and isinstance(t.get("body"), str)][:8]


def mutants(source: str, limit: int = 20) -> list[tuple[str, str]]:
    """(function name, mutated source) pairs, each with ONE check removed: a require, an if-revert, a revert, or an
    access modifier (only*) on a function header."""
    code = strip_comments_and_strings(source)
    spans: list[tuple[int, int]] = []
    for match in re.finditer(r"\brequire\s*\([^;]*\);|\bif\s*\([^)]*\)\s*revert\b[^;]*;|\brevert\s+\w+\([^;]*\);", code):
        spans.append((match.start(), match.end()))
    for header in re.finditer(r"\bfunction\s+\w+\s*\([^)]*\)[^{;]*", code):
        for mod in re.finditer(r"\bonly\w+(?:\s*\([^)]*\))?", header.group(0)):
            spans.append((header.start() + mod.start(), header.start() + mod.end()))
    out: list[tuple[str, str]] = []
    for start, end in sorted(spans)[:limit]:
        fn = None
        for f in re.finditer(r"\bfunction\s+(\w+)", code[:end]):
            fn = f.group(1)
        out.append((fn or "?", source[:start] + " " * (end - start) + source[end:]))
    return out
