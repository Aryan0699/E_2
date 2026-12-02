"""Fail closed if classifier dependencies or the loaded model configuration drift."""
import importlib
from input_guardrails.config.model_runtime import MODEL_RUNTIME_VERSIONS
from input_guardrails.core.exceptions import GuardrailError

SUPPORTED_MODEL_TYPES = frozenset({'deberta-v2', 'modernbert'})
# Accepted (benign, malicious) label names, by model family.
LABEL_SCHEMES = (('BENIGN', 'MALICIOUS'), ('SAFE', 'INJECTION'), ('LABEL_0', 'LABEL_1'))


def malicious_label_index(id2label: dict) -> int:
    """Index of the malicious class; fail closed on any other label layout."""
    labels = {int(i): str(label).upper() for i, label in id2label.items()}
    for benign, malicious in LABEL_SCHEMES:
        if labels == {0: benign, 1: malicious}:
            return 1
        if labels == {0: malicious, 1: benign}:
            return 0
    raise GuardrailError('MODEL_LABEL_MAPPING_INVALID')


def verify_runtime_versions() -> None:
    for distribution, expected in MODEL_RUNTIME_VERSIONS.items():
        module_name = distribution.replace('-', '_')
        try:
            actual = importlib.import_module(module_name).__version__
        except Exception:
            raise GuardrailError('MODEL_RUNTIME_UNAVAILABLE') from None
        if (actual.split('+', 1)[0] if distribution == 'torch' else actual) != expected:
            raise GuardrailError('MODEL_RUNTIME_VERSION_MISMATCH')


def verify_model_configuration(model, serialized: dict) -> None:
    """Reject another architecture, head shape, or changed serialized configuration."""
    try:
        config = model.config
        # Prompt Guard 2 and protectai are deberta-v2; Horizon is modernbert.
        if (config.model_type not in SUPPORTED_MODEL_TYPES
                or serialized.get('model_type') != config.model_type):
            raise GuardrailError('MODEL_CONFIG_MISMATCH')
        if config.num_labels != 2 or getattr(model.classifier, 'out_features', None) != 2:
            raise GuardrailError('MODEL_CONFIG_MISMATCH')
        for name in ('hidden_size', 'num_attention_heads', 'num_hidden_layers', 'max_position_embeddings'):
            if name not in serialized or getattr(config, name, None) != serialized[name]:
                raise GuardrailError('MODEL_CONFIG_MISMATCH')
    except GuardrailError:
        raise
    except Exception:
        raise GuardrailError('MODEL_CONFIG_VALIDATION_FAILED') from None
