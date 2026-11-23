from dataclasses import dataclass, field, fields
from pathlib import Path
import math
import os
from urllib.parse import urlsplit
from typing import Mapping

ROOT = Path(__file__).resolve().parents[1]

@dataclass(frozen=True)
class Settings:
    # Injection classifier backend: "horizon" (local HF model, default) or "ollama" (local Ollama server).
    classifier_backend: str = "horizon"
    ollama_url: str = "http://localhost:11434"
    ollama_model: str = "gemma2:9b"
    ollama_context_tokens: int = 8192
    ollama_window_chars: int = 3000
    ollama_overlap_chars: int = 300
    ollama_keep_alive: str = "30m"
    model_repository: str = "Horizon-Labs/prompt-injection-guard-base"
    model_path: Path = ROOT / "data/models/horizon"
    device: str = "cpu"
    model_window_tokens: int = 2048
    model_overlap_tokens: int = 256
    model_load_timeout_seconds: int = 180
    inference_timeout_seconds: int = 90
    request_timeout_seconds: int = 120
    cpu_threads: int = 4
    keyring_service: str = "input-guardrails/vault/v1"
    nlp_model: str = "en_core_web_sm"
    language: str = "en"
    phone_region: str = "IN"
    person_threshold: float = 0.85
    ambiguous_person_threshold: float = 0.95
    ambiguous_names: tuple[str, ...] = ("mark", "grace", "will")
    ens_suffixes: tuple[str, ...] = ("eth",)
    contact_aliases: Mapping[str, Mapping[str, str]] = field(default_factory=dict, repr=False)
    database_path: Path = ROOT / "data/vault_v2.db"
    log_path: Path = ROOT / "logs/guardrails.jsonl"
    max_input_bytes: int = 65536
    max_decode_candidates: int = 64
    max_decoded_bytes: int = 262144
    decode_depth: int = 2
    decode_expansion: int = 4
    base64_min_length: int = 24
    hex_min_length: int = 32
    printable_ratio: float = 0.90
    max_entity_matches: int = 512
    max_model_windows: int = 64
    max_concurrent_inference: int = 1
    max_context_users: int = 1024
    max_user_id_bytes: int = 1024
    max_session_id_bytes: int = 1024
    max_prompt_id_bytes: int = 1024
    history_turns: int = 5
    history_bytes: int = 1048576
    mnemonic_context_tokens: int = 12
    partial_mnemonic_words: int = 6
    mnemonic_language: str = "english"
    log_rotation_bytes: int = 10485760
    log_backups: int = 5

    def __post_init__(self):
        for item in fields(self):
            value = getattr(self, item.name)
            if item.type is int and (type(value) is not int or value <= 0):
                raise ValueError("INVALID_CONFIGURATION")
            if item.type is float and (isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value)):
                raise ValueError("INVALID_CONFIGURATION")
            if item.type is str and (not isinstance(value, str) or not value.strip()):
                raise ValueError("INVALID_CONFIGURATION")
        for name in ("model_path", "database_path", "log_path"):
            object.__setattr__(self, name, Path(getattr(self, name)))
        if self.classifier_backend not in {"ollama", "horizon"}:
            raise ValueError("INVALID_CLASSIFIER_BACKEND")
        url = urlsplit(self.ollama_url)
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("INVALID_OLLAMA_URL")
        if self.ollama_overlap_chars >= self.ollama_window_chars:
            raise ValueError("INVALID_WINDOW_OVERLAP")
        if self.device not in {"cpu", "cuda", "mps"}:
            raise ValueError("INVALID_MODEL_DEVICE")
        if self.model_overlap_tokens >= self.model_window_tokens - 2:
            raise ValueError("INVALID_WINDOW_OVERLAP")
        if self.decode_depth > 2 or self.decode_expansion > 4 or self.history_turns > 5:
            raise ValueError("UNSAFE_CONFIGURATION")
        from types import MappingProxyType
        object.__setattr__(self, "contact_aliases", MappingProxyType({
            user: MappingProxyType(dict(aliases)) for user, aliases in self.contact_aliases.items()
        }))
        if not 0 <= self.person_threshold <= self.ambiguous_person_threshold <= 1:
            raise ValueError("INVALID_PERSON_THRESHOLDS")
        if not self.ens_suffixes or any(not suffix or "." in suffix for suffix in self.ens_suffixes):
            raise ValueError("INVALID_ENS_SUFFIX")
        if not 0.9 <= self.printable_ratio <= 1:
            raise ValueError("INVALID_PRINTABLE_RATIO")

    @classmethod
    def from_env(cls):
        """Read non-secret environment overrides; never read keys or .env files."""
        overrides = {}
        for name in ("model_path", "database_path", "log_path", "device", "nlp_model"):
            value = os.environ.get("INPUT_GUARDRAILS_" + name.upper())
            if value is not None:
                overrides[name] = Path(value) if name.endswith("_path") else value
        for name in ("classifier_backend", "ollama_url", "ollama_model"):
            value = os.environ.get("INPUT_GUARDRAILS_" + name.upper())
            if value is not None:
                overrides[name] = value.strip().lower() if name == "classifier_backend" else value.strip()
        return cls(**overrides)
