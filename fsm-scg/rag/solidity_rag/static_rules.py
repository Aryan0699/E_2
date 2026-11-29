"""Deterministic safety rules for generated contracts (no LLM). Any finding blocks the contract."""
import re

from .oz import bad_imports
from .repair import strip_comments_and_strings

_RULES = [
    ("selfdestruct", re.compile(r"\bselfdestruct\s*\("), "selfdestruct is not allowed"),
    ("delegatecall", re.compile(r"\.delegatecall\s*\("), "delegatecall is not allowed"),
    ("tx_origin", re.compile(r"\btx\.origin\b"), "tx.origin must not be used for authorization"),
    ("assembly", re.compile(r"\bassembly\s*(\(\s*\"memory-safe\"\s*\))?\s*\{"), "inline assembly is not allowed"),
]


def _bodies(code: str, header: re.Pattern) -> list[str]:
    out = []
    for match in header.finditer(code):
        start = code.find("{", match.end() - 1)
        if start < 0:
            continue
        depth = 0
        for k in range(start, len(code)):
            if code[k] == "{":
                depth += 1
            elif code[k] == "}":
                depth -= 1
                if depth == 0:
                    out.append(code[start:k + 1])
                    break
    return out


def check(source: str) -> list[dict[str, str]]:
    """Returns findings [{rule, detail}]; empty means the contract passed."""
    code = strip_comments_and_strings(source)
    findings = [{"rule": rule, "detail": detail} for rule, pattern, detail in _RULES if pattern.search(code)]
    for statement in bad_imports(source):
        findings.append({"rule": "import", "detail": f"import outside OpenZeppelin: {statement}"})
    # Deployed through a CREATE2 factory: msg.sender in the constructor is the factory, never the user.
    # Both the body and the base-contract arguments, e.g. `Ownable(msg.sender)`.
    headers = [m.group(1) for m in re.finditer(r"\bconstructor\s*\([^)]*\)([^{]*)\{", code)]
    for body in _bodies(code, re.compile(r"\bconstructor\s*\([^)]*\)[^{]*\{")) + headers:
        if "msg.sender" in body:
            findings.append({"rule": "constructor_msg_sender", "detail": "msg.sender in the constructor is the factory; use initialOwner"})
    # Every function that sends ETH must be protected against re-entrancy.
    sends_eth = re.compile(r"\.call\s*\{\s*value\s*:|\bpayable\s*\([^)]*\)\s*\.(?:transfer|send)\s*\(")
    for match in re.finditer(r"\bfunction\s+(\w+)\s*\([^)]*\)([^{;]*)\{", code):
        body = _bodies(code[match.start():], re.compile(r"\bfunction\b[^{]*\{"))[0]
        if sends_eth.search(body) and "nonReentrant" not in match.group(2):
            findings.append({"rule": "reentrancy_guard", "detail": f"{match.group(1)} sends ETH without nonReentrant"})
    # Locked ether: a payable entry point, but nothing can ever send ETH out.
    accepts = re.search(r"\bfunction\s+\w+\s*\([^)]*\)[^{;]*\bpayable\b", code) \
        or re.search(r"\b(?:receive|fallback)\s*\([^)]*\)\s*external\s+payable", code)
    sends = sends_eth.search(code)
    if accepts and not sends:
        findings.append({"rule": "locked_ether", "detail": "the contract accepts ETH but has no way to send it out"})
    return findings
