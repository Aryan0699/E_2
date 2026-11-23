from input_guardrails.core.interfaces import InjectionClassifier


def create_injection_classifier(settings) -> InjectionClassifier:
    """Build the classifier selected by ``settings.classifier_backend``.

    Imports are lazy so the Ollama backend never imports torch/transformers.
    """
    if settings.classifier_backend == 'ollama':
        from input_guardrails.adapters.injection_classifier.ollama_classifier import OllamaInjectionClassifier
        return OllamaInjectionClassifier(settings)
    if settings.classifier_backend == 'horizon':
        from input_guardrails.adapters.injection_classifier.horizon_classifier import HorizonInjectionClassifier
        return HorizonInjectionClassifier(settings)
    raise ValueError('INVALID_CLASSIFIER_BACKEND')


__all__ = ['InjectionClassifier', 'create_injection_classifier']
