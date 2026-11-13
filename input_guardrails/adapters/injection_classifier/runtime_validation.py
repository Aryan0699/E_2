"""Fail closed if dependencies or initialized ModernBERT semantics drift."""
import importlib
import math
from input_guardrails.config.model_runtime import HORIZON_RUNTIME_VERSIONS
from input_guardrails.core.exceptions import GuardrailError


def verify_runtime_versions() -> None:
    for distribution, expected in HORIZON_RUNTIME_VERSIONS.items():
        module_name = distribution.replace('-', '_')
        try:
            actual = importlib.import_module(module_name).__version__
        except Exception:
            raise GuardrailError('MODEL_RUNTIME_UNAVAILABLE') from None
        if (actual.split('+', 1)[0] if distribution == 'torch' else actual) != expected:
            raise GuardrailError('MODEL_RUNTIME_VERSION_MISMATCH')


def verify_model_configuration(model, serialized: dict) -> None:
    """Inspect initialized buffers too: retaining a config field is not enough.

    This adapter supports the pinned model's default per-layer RoPE scheme. New
    architectures/scaling types must be deliberately validated before enabling.
    """
    import torch
    try:
        config = model.config
        for name in ('model_type', 'hidden_size', 'num_attention_heads', 'num_hidden_layers',
                     'max_position_embeddings', 'local_attention', 'classifier_pooling', 'norm_eps'):
            if name not in serialized or getattr(config, name, None) != serialized[name]:
                raise GuardrailError('MODEL_CONFIG_MISMATCH')
        if config.model_type != 'modernbert' or config.layer_types != serialized['layer_types']:
            raise GuardrailError('MODEL_CONFIG_MISMATCH')
        layers = model.model.layers
        if len(layers) != config.num_hidden_layers or [layer.attention_type for layer in layers] != serialized['layer_types']:
            raise GuardrailError('MODEL_CONFIG_MISMATCH')
        parameters = serialized['rope_parameters']
        if set(parameters) != set(config.layer_types) or config.rope_parameters != parameters:
            raise GuardrailError('MODEL_ROPE_CONFIG_MISMATCH')
        dim = config.hidden_size // config.num_attention_heads
        for layer_type, params in parameters.items():
            theta = params['rope_theta']
            if params.get('rope_type') != 'default' or isinstance(theta, bool) or not math.isfinite(theta) or theta <= 0:
                raise GuardrailError('MODEL_ROPE_CONFIG_UNSUPPORTED')
            expected = 1 / (float(theta) ** (torch.arange(0, dim, 2, dtype=torch.float32) / dim))
            actual = getattr(model.model.rotary_emb, layer_type + '_inv_freq')
            if (actual.shape != expected.shape or not torch.isfinite(actual).all().item()
                or not torch.allclose(actual.detach().float().cpu(), expected, rtol=1e-6, atol=1e-8)):
                raise GuardrailError('MODEL_ROPE_CONFIG_MISMATCH')
        for layer in layers:
            expected_window = config.local_attention // 2 + 1 if layer.attention_type == 'sliding_attention' else None
            if layer.attn.sliding_window != expected_window or layer.mlp_norm.eps != serialized['norm_eps']:
                raise GuardrailError('MODEL_CONFIG_MISMATCH')
    except GuardrailError:
        raise
    except Exception:
        raise GuardrailError('MODEL_CONFIG_VALIDATION_FAILED') from None
