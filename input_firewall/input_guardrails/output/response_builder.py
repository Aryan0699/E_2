from input_guardrails.core.enums import Verdict
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.types import Request
from input_guardrails.output.response_models import GuardrailResponse
from input_guardrails.output.reasons import block_reason
from input_guardrails.stages.stage3_entity_replacement import PreparedEntities

class ResponseBuilder:
    def build(self, request: Request, trace_id: str, verdict: Verdict, flags,
              *, reason_code: str, blocking_stage: str | None = None,
              score: float | None = None, prepared: PreparedEntities | None = None,
              seed_word_count: int = 0) -> GuardrailResponse:
        blocked = verdict == Verdict.BLOCK
        if not blocked and (prepared is None or not prepared.committed or prepared.sanitized_text is None):
            raise GuardrailError('UNCOMMITTED_OUTPUT')
        return GuardrailResponse(
            trace_id=trace_id, prompt_id=request.prompt_id, session_id=request.session_id,
            user_id=request.user_id, source=request.source.value,
            status='BLOCKED' if blocked else 'SUCCESS', verdict=verdict.value,
            blocked=blocked, requires_review=verdict == Verdict.SUSPICIOUS,
            seed_word_count=seed_word_count,
            risk='HIGH' if blocked else 'MEDIUM' if verdict == Verdict.SUSPICIOUS else 'LOW',
            flags=tuple(sorted(flags)), reason_code=reason_code,
            block_reason=block_reason(reason_code) if blocked else None,
            injection_score=score,
            blocking_stage=blocking_stage if blocked else None,
            sanitized_prompt=None if blocked else prepared.sanitized_text,
            placeholders=() if blocked else tuple(prepared.placeholders),
        )
