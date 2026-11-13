from dataclasses import dataclass
import math
from input_guardrails.config.thresholds import THRESHOLDS
from input_guardrails.core.enums import Tag, Verdict
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.interfaces import InjectionClassifier
from input_guardrails.stages.stage3_entity_detection import PreparedEntities

@dataclass(frozen=True)
class InjectionResult:
    verdict: Verdict
    score: float

class InjectionDetectionStage:
    def __init__(self, classifier: InjectionClassifier):
        self.classifier = classifier

    def run(self, prepared: PreparedEntities, tag: Tag) -> InjectionResult:
        if prepared.sanitized_text is None:
            raise GuardrailError('SANITIZED_TEXT_UNAVAILABLE')
        try:
            score = self.classifier.predict_many((prepared.sanitized_text, *prepared.sanitized_decoded))
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('CLASSIFIER_FAILED') from None
        if isinstance(score, bool) or not isinstance(score, (int, float)) or not math.isfinite(score) or not 0 <= score <= 1:
            raise GuardrailError('MODEL_SCORE_INVALID')
        suspicious, block = THRESHOLDS[Tag(tag)]
        verdict = Verdict.BLOCK if score >= block else Verdict.SUSPICIOUS if score >= suspicious else Verdict.ALLOW
        return InjectionResult(verdict, float(score))
