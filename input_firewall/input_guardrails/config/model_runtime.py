"""Pinned runtime for the local Llama Prompt Guard 2 classifier."""
from types import MappingProxyType

MODEL_RUNTIME_VERSIONS = MappingProxyType({
    'transformers': '5.17.0',
    'huggingface-hub': '1.33.0',
    'tokenizers': '0.23.3',
    'safetensors': '0.8.0',
    'torch': '2.15.0',  # Official +cpu/+CUDA build suffixes are permitted.
})
