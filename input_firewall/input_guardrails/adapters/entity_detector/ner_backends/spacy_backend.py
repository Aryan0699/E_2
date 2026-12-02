"""Baseline backend: spaCy NER through Presidio, PERSON only."""
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable, GuardrailError

from . import NerSpan


class SpacyPresidioBackend:
    name = "spacy"
    label_map = {"PERSON": Category.PERSON_NAME}

    def __init__(self, settings):
        self.settings = settings
        self.model_id = settings.nlp_model
        try:
            import spacy
            from presidio_analyzer import AnalyzerEngine, RecognizerRegistry
            from presidio_analyzer.nlp_engine import SpacyNlpEngine
            from presidio_analyzer.predefined_recognizers import SpacyRecognizer
        except ImportError:
            raise DependencyUnavailable('ENTITY_DEPENDENCY_UNAVAILABLE') from None
        try:
            # Explicit local load prevents spaCy/Presidio auto-download behavior.
            model = spacy.load(settings.nlp_model)
            if 'ner' not in model.pipe_names:
                raise GuardrailError('PERSON_NER_UNAVAILABLE')
            engine = SpacyNlpEngine(models=[{'lang_code': settings.language, 'model_name': settings.nlp_model}])
            engine.nlp = {settings.language: model}
            registry = RecognizerRegistry(supported_languages=[settings.language])
            registry.add_recognizer(SpacyRecognizer(supported_entities=['PERSON'], supported_language=settings.language))
            self._analyzer = AnalyzerEngine(nlp_engine=engine, registry=registry,
                                            supported_languages=[settings.language], log_decision_process=False)
        except GuardrailError:
            raise
        except Exception:
            raise DependencyUnavailable('LOCAL_PERSON_MODEL_UNAVAILABLE') from None

    def predict(self, text: str) -> list[NerSpan]:
        # score_threshold=0 returns raw scores; the detector applies the threshold.
        results = self._analyzer.analyze(text=text, language=self.settings.language,
                                         entities=['PERSON'], score_threshold=0.0)
        return [NerSpan(r.start, r.end, r.entity_type, float(r.score)) for r in results]
