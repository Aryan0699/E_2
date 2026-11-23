from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
from input_guardrails.adapters.injection_classifier import create_injection_classifier
from input_guardrails.audit.audit_logger import AuditLogger
from input_guardrails.bootstrap import open_vault
from input_guardrails.config.settings import Settings
from input_guardrails.core.pipeline import GuardrailPipeline


def create_guardrail(settings: Settings | None = None) -> GuardrailPipeline:
    settings = settings or Settings.from_env()
    classifier = create_injection_classifier(settings)
    vault = audit = None
    try:
        detector = PresidioDetector(settings)
        vault = open_vault(settings)
        audit = AuditLogger(settings)
        # Horizon loads lazily (a missing model yields Stage-3 BLOCK); Ollama is checked at construction.
        return GuardrailPipeline(settings, classifier=classifier, entity_detector=detector, vault=vault, audit=audit)
    except Exception:
        classifier.close()
        if vault is not None:
            vault.close()
        if audit is not None:
            audit.close()
        raise
