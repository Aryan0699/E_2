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
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable

from .oz import OZ_NODE_MODULES
from .repair import SOLC, strip_comments_and_strings
from .util import ROOT

FORGE = ROOT / "tools" / "foundry" / "forge.exe"
FORGE_STD = Path(__file__).resolve().parent / "foundry"  # our own self-contained Test.sol
ROLE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,30}$")


def _ident(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", text)[:40] or "x"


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


class Suite:
    """Builds the test file for one contract."""

    def __init__(self, contract_name: str, abi: list[dict], extracted: dict, fixtures: list[dict]):
        self.name = contract_name
        self.fns = {f["name"]: f for f in abi if f.get("type") == "function"}
        self.extracted = extracted
        self.fixtures = {f["action"]: f for f in fixtures if isinstance(f, dict) and f.get("action")}
        roles = {a["role"].lower() for a in extracted.get("actors", []) if ROLE_RE.match(str(a.get("role", "")))}
        roles |= {"owner", "stranger"}
        self.roles = {r: r for r in sorted(roles)}
        self.tests: list[tuple[str, list[str], str]] = []  # (name, requirement ids, body)

    # -- calling a fixture -----------------------------------------------------------------------------------
    def _call(self, action: str, as_role: str | None = None, expect: str = "ok") -> str:
        fx = self.fixtures[action]
        fn = self.fns[fx.get("function", action)]
        args = fx.get("args", [])
        inputs = fn.get("inputs", [])
        if len(args) != len(inputs):
            raise ValueError(f"fixture {action}: {len(args)} args for {_sig(fn)}")
        encoded = ", ".join([json.dumps(_sig(fn))] + [_lit(a, i["type"], self.roles) for a, i in zip(args, inputs)])
        role = (as_role or fx.get("as") or "owner").lower()
        who = self.roles.get(role, "stranger")
        value = str(fx.get("value_wei", "0")).replace(",", "")
        value = value if re.fullmatch(r"\d{1,40}", value) else "0"
        assertion = {"ok": f'assertTrue(ok, "{action} as {role} should succeed");',
                     "revert": f'assertFalse(ok, "{action} as {role} should revert");'}[expect]
        return f"{{ vm.prank({who}); (bool ok,) = address(c).call{{value: {value}}}(abi.encodeWithSignature({encoded})); {assertion} }}"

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
        return [self._call(pre) for pre in self._setup_chain(action)]

    def _reqs(self, quote: str) -> list[str]:
        return [r["id"] for r in self.extracted.get("requirements", []) if quote and (quote.lower() in r.get("quote", "").lower() or r.get("quote", "").lower() in quote.lower())]

    def add(self, name: str, reqs: list[str], lines: list[str]) -> None:
        self.tests.append((f"test_{_ident(name)}", reqs, "\n        ".join(lines)))

    # -- templates -----------------------------------------------------------------------------------------
    def build_templates(self) -> None:
        if "owner" in self.fns:
            self.add("ownership", [], ['(bool ok, bytes memory out) = address(c).call(abi.encodeWithSignature("owner()"));',
                                       "assertTrue(ok);", "assertEq(abi.decode(out, (address)), owner);"])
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
                self.add(f"perm_{action}_{role}_succeeds", reqs, self._with_setup(action) + [self._call(action, role, "ok")])
            # "X can do A" is not "ONLY X can do A": negatives only for actions the user made exclusive.
            for action in actor.get("only", []):
                if action not in self.fixtures:
                    continue
                for other in [r for r in self.roles if r not in can.get(action, set())]:
                    self.add(f"perm_{action}_{other}_reverts", reqs, self._with_setup(action) + [self._call(action, other, "revert")])
            for action in actor.get("cannot", []):
                if action in self.fixtures and role in self.roles:
                    self.add(f"forbidden_{action}_{role}", reqs, self._with_setup(action) + [self._call(action, role, "revert")])
        for rule in self.extracted.get("order_rules", []):
            action, after = rule.get("action"), rule.get("only_after")
            if action in self.fixtures and after in self._setup_chain(action):
                chain = self._setup_chain(action)
                before = chain[:chain.index(after)]
                self.add(f"order_{action}_before_{after}_reverts", self._reqs(rule.get("quote", "")),
                         [self._call(p) for p in before] + [self._call(action, None, "revert")])
        for flow in self.extracted.get("value_flows", []):
            action = flow.get("action")
            if flow.get("asset") != "ETH" or action not in self.fixtures:
                continue
            lines = self._with_setup(action) + ["uint256 beforeBal = address(c).balance;", self._call(action)]
            lines.append("assertGt(address(c).balance, beforeBal);" if flow.get("direction") == "in" else "assertLt(address(c).balance, beforeBal);")
            self.add(f"flow_{action}_{flow.get('direction')}", self._reqs(flow.get("quote", "")), lines)
        # A stranger calling anything never ends up with more ETH (fuzzed numbers).
        for fn in self.fns.values():
            if fn.get("stateMutability") in ("view", "pure"):
                continue
            try:
                args = ", ".join([json.dumps(_sig(fn))] + [("amount" if i["type"].startswith("uint") else _lit(0, i["type"], self.roles)) for i in fn.get("inputs", [])])
            except ValueError:
                continue
            self.tests.append((f"testFuzz_stranger_{_ident(fn['name'])}", [],
                               "uint256 amount = bound(seed, 0, 1e24);\n        uint256 beforeBal = stranger.balance;\n        "
                               f"vm.prank(stranger); address(c).call(abi.encodeWithSignature({args}));\n        "
                               "assertLe(stranger.balance, beforeBal);"))

    def add_llm_tests(self, tests: list[dict]) -> None:
        for t in tests:
            body = str(t.get("body", ""))
            # Blind tests may only use the harness: no cheatcodes that rewrite state, no imports, no new contracts.
            if re.search(r"\b(vm\.(store|etch|deal|mockCall)|import|new\s+\w+|selfdestruct|assembly)\b", body.replace("vm.deal(", "VMDEAL(")):
                continue
            self.add(f"llm_{t.get('name', 'case')}", [str(r) for r in t.get("requirement_ids", [])], [body])

    def render(self) -> str:
        role_decls = "\n    ".join(f"address {r} = makeAddr(\"{r}\");" for r in self.roles if r != "owner")
        deals = "\n        ".join(f"vm.deal({r}, 100 ether);" for r in self.roles)
        tests = "\n\n    ".join(
            (f"function {name}(uint256 seed) public {{\n        {body}\n    }}" if name.startswith("testFuzz")
             else f"function {name}() public {{\n        {body}\n    }}") for name, _, body in self.tests)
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
    results = {}
    for suite in json.loads(done.stdout[start:]).values():
        for name, outcome in suite.get("test_results", {}).items():
            results[name.split("(")[0]] = outcome.get("status") == "Success"
    return {"compiled": True, "results": results, "error": ""}


BLIND_SYSTEM = """You write Foundry test bodies that check a smart contract does what the USER asked. You have NOT seen the
source code: only the user's request, a structured reading of it and the contract's ABI. Fresh session.
The harness gives you: `c` (the contract, call it only through `address(c).call(abi.encodeWithSignature(...))` or
`c.<function>(...)`), role addresses (`owner`, `stranger`, and one variable per role name), each funded with 100 ether,
and forge-std (`vm.prank`, `vm.warp`, `assertEq`, `assertTrue`, ...). Each test body runs after setUp (fresh deploy).
Write 3-8 tests, each checking ONE requirement from the user's point of view (positive and negative behaviour),
using only functions in the ABI. No imports, no new contracts, no vm.store/etch/mockCall.
Return JSON {"tests":[{"name":"snake_case","requirement_ids":["R1"],"body":"<solidity statements>"}]}"""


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
