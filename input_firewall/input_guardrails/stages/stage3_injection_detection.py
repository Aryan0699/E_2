"""Classify prepared visible and decoded views without persisting entities."""
from dataclasses import dataclass
import math

from input_guardrails.config.thresholds import THRESHOLDS
from input_guardrails.core.enums import Source, Verdict
from input_guardrails.core.exceptions import GuardrailError
from input_guardrails.core.interfaces import InjectionClassifier
from input_guardrails.core.types import Canonicalized


@dataclass(frozen=True)
class InjectionResult:
    verdict: Verdict
    score: float


class InjectionDetectionStage:
    def __init__(self, classifier: InjectionClassifier):
        self.classifier = classifier

    def run(self, canonical: Canonicalized, source: Source,
            *, views: tuple[str, ...] | None = None) -> InjectionResult:
        if views is None:
            views = (canonical.scan_text, *(segment.text for segment in canonical.decoded_segments))
        try:
            score = self.classifier.predict_many(views)
        except GuardrailError:
            raise
        except Exception:
            raise GuardrailError('CLASSIFIER_FAILED') from None
        if (isinstance(score, bool) or not isinstance(score, (int, float))
            or not math.isfinite(score) or not 0 <= score <= 1):
            raise GuardrailError('MODEL_SCORE_INVALID')
        suspicious, block = THRESHOLDS[Source(source)]
        if block >= 1.0 and suspicious >= 1.0:
            verdict = Verdict.ALLOW
        else:
            verdict = (Verdict.BLOCK if score >= block else
                       Verdict.SUSPICIOUS if score >= suspicious else Verdict.ALLOW)
        return InjectionResult(verdict, float(score))
