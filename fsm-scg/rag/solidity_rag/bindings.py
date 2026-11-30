"""Privacy bindings: numbers the user gave stay hidden from every LLM.

Core sends text with placeholders (<Placeholder_Number7>) plus a separate `bindings` list:
    [{"token": "<Placeholder_Number7>", "identifier": "PH_NUMBER_7", "value": "4"}]
The LLM only ever sees the token and the identifier. It writes the identifier in code as if it were the number
(e.g. `quorum = PH_NUMBER_7;`, `fee = amount * PH_NUMBER_2 / 100;`, `PH_NUMBER_3 * 1 days`).

`bind()` turns that ABSTRACT source into CONCRETE source for the compiler, Slither and forge only:
    PH_NUMBER_7  ->  (4/*PH_NUMBER_7*/)
`unbind()` reverses it in anything that goes back to an LLM (compiler errors, Slither descriptions), so a value can
never leak through an error message. The value is never inserted into a prompt.
"""
import re
from typing import Any

IDENT = re.compile(r"^PH_[A-Z0-9_]{1,60}$")
NUMBER = re.compile(r"^\d+(\.\d+)?$")
BOUND = re.compile(r"\(\s*[0-9.]+\s*/\*(PH_[A-Z0-9_]+)\*/\s*\)")


class Bindings:
    def __init__(self, raw: Any):
        self.items: list[dict[str, str]] = []
        for b in raw if isinstance(raw, list) else []:
            if not isinstance(b, dict):
                continue
            token, ident, value = b.get("token"), b.get("identifier"), b.get("value")
            # Anything malformed is dropped: the value can only ever be a plain number (no code injection).
            if isinstance(token, str) and isinstance(ident, str) and IDENT.match(ident) and isinstance(value, str) and NUMBER.match(value):
                self.items.append({"token": token, "identifier": ident, "value": value})

    def __bool__(self) -> bool:
        return bool(self.items)

    def prompt_table(self) -> str:
        """For the LLM: tokens and identifiers only, NEVER values."""
        if not self.items:
            return ""
        rows = "\n".join(f"- {b['token']} -> write `{b['identifier']}` in Solidity" for b in self.items)
        return (
            "HIDDEN VALUES: the user gave these numbers but they are hidden from you for privacy. Do NOT ask about them "
            "and do NOT invent their values. In Solidity, write the identifier exactly where the number goes, as if it "
            "were a number literal (e.g. `quorumPercent = PH_NUMBER_7;`, `amount * PH_NUMBER_2 / 100`, "
            "`PH_NUMBER_3 * 1 days`). Never declare these identifiers yourself; they are substituted automatically. "
            "A value may be a decimal, so scale it inside the expression when the result must be an integer "
            "(e.g. `PH_NUMBER_2 * 100` for basis points). In Foundry tests use the same identifiers.\n" + rows
        )

    def bind(self, text: str) -> str:
        """ABSTRACT -> CONCRETE (tools only)."""
        for b in self.items:
            text = re.sub(rf"\b{b['identifier']}\b", f"({b['value']}/*{b['identifier']}*/)", text)
        return text

    def bind_clean(self, text: str) -> str:
        """CONCRETE without markers: the final source returned to core."""
        for b in self.items:
            text = re.sub(rf"\b{b['identifier']}\b", f"({b['value']})", text)
        return text

    def unbind(self, text: str) -> str:
        """CONCRETE -> ABSTRACT in anything an LLM will read (compiler errors, scanner text)."""
        return BOUND.sub(lambda m: m.group(1), text)

    def bind_args(self, value: Any) -> Any:
        """Fixture args (JSON) may use an identifier as a value: substitute it (tests only; never sent to an LLM)."""
        if isinstance(value, str):
            for b in self.items:
                if value.strip() == b["identifier"]:
                    return b["value"]
            return value
        if isinstance(value, list):
            return [self.bind_args(v) for v in value]
        if isinstance(value, dict):
            return {k: self.bind_args(v) for k, v in value.items()}
        return value
