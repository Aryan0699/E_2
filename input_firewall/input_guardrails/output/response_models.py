from dataclasses import asdict, dataclass

@dataclass(frozen=True, repr=False)
class GuardrailResponse:
    trace_id: str
    prompt_id: str
    session_id: str
    user_id: str
    source: str
    status: str
    verdict: str
    blocked: bool
    requires_review: bool
    seed_word_count: int
    risk: str
    flags: tuple[str, ...]
    reason_code: str
    block_reason: str | None = None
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
