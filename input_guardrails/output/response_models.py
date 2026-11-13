from dataclasses import asdict, dataclass

@dataclass(frozen=True, repr=False)
class GuardrailResponse:
    trace_id: str
    user_id: str
    tag: str
    status: str
    verdict: str
    blocked: bool
    requires_review: bool
    risk: str
    flags: tuple[str, ...]
    reason_code: str
    injection_score: float | None = None
    blocking_stage: str | None = None
    sanitized_prompt: str | None = None
    placeholders: tuple[dict[str, str], ...] = ()

    def to_dict(self) -> dict:
        output = asdict(self)
        output["flags"] = list(self.flags)
        output["placeholders"] = list(self.placeholders)
        if self.blocked:
            output.pop('sanitized_prompt')
            output.pop('placeholders')
        return output
