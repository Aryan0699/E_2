"""OpenZeppelin-aware compilation for the contract service.

Generated contracts may import ONLY @openzeppelin/contracts(-upgradeable), resolved from the same pinned 5.7.0
packages core uses (core/node_modules), so Python and core compile exactly the same code.
"""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from .repair import SOLC
from .util import ROOT

OZ_NODE_MODULES = Path(os.environ.get("OZ_NODE_MODULES") or (ROOT.parent.parent / "core" / "node_modules")).resolve()
ALLOWED_IMPORT = re.compile(r'^\s*import\s+(?:\{[^}]*\}\s+from\s+)?"(@openzeppelin/contracts(?:-upgradeable)?/[A-Za-z0-9_/.-]+\.sol)"\s*;', re.M)
ANY_IMPORT = re.compile(r'^\s*import\b[^;]*;', re.M)
REMAPS = ["@openzeppelin/contracts/=@openzeppelin/contracts/", "@openzeppelin/contracts-upgradeable/=@openzeppelin/contracts-upgradeable/"]


def bad_imports(source: str) -> list[str]:
    """Imports that are not one of the two pinned OpenZeppelin packages (or try to escape them)."""
    bad = []
    for statement in ANY_IMPORT.findall(source):
        match = ALLOWED_IMPORT.match(statement)
        if not match or ".." in match.group(1):
            bad.append(" ".join(statement.split())[:120])
    return bad


def compile_oz(source: str, evm_version: str = "cancun", solc: Path = SOLC) -> tuple[bool, str, dict[str, dict[str, Any]]]:
    """Returns (ok, errors, {ContractName: {"abi": [...], "bin": "..."}}) for contracts defined in `source`."""
    imports = bad_imports(source)
    if imports:
        return False, "Error: only @openzeppelin/contracts imports are allowed: " + "; ".join(imports), {}
    if not solc.exists():
        return False, "Error: project-local solc unavailable", {}
    with tempfile.TemporaryDirectory() as tmp:
        target = Path(tmp) / "Contract.sol"
        target.write_text(source, encoding="utf-8")
        done = subprocess.run(
            [str(solc), "--base-path", tmp, "--include-path", str(OZ_NODE_MODULES), "--evm-version", evm_version,
             "--optimize", "--combined-json", "abi,bin", str(target)],
            capture_output=True, text=True, cwd=tmp)
    if done.returncode != 0:
        errors = "\n".join(b for b in re.split(r"\n(?=\w+(?:Error|Warning)?:)", done.stderr) if "Error" in b[:40])
        return False, (errors or done.stderr)[-3000:], {}
    contracts = {}
    for key, value in json.loads(done.stdout).get("contracts", {}).items():
        path, name = key.rsplit(":", 1)
        if path.endswith("Contract.sol") and value.get("bin"):
            abi = value["abi"] if isinstance(value["abi"], list) else json.loads(value["abi"])
            contracts[name] = {"abi": abi, "bin": value["bin"]}
    return True, "", contracts


def compiler_for(evm_version: str):
    """compile_and_repair-compatible compiler: (source) -> (ok, errors)."""
    def compile_fn(source: str) -> tuple[bool, str]:
        ok, errors, _ = compile_oz(source, evm_version)
        return ok, errors
    return compile_fn
