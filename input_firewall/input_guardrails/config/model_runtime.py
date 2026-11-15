"""Tested runtime for the real Horizon/ModernBERT adapter, not alternate models."""
from types import MappingProxyType

HORIZON_RUNTIME_VERSIONS = MappingProxyType({
    'transformers': '5.17.0',
    'huggingface-hub': '1.33.0',
    'tokenizers': '0.23.3',
    'safetensors': '0.8.0',
    'torch': '2.15.0',  # Official +cpu/+CUDA build suffixes are permitted.
})
