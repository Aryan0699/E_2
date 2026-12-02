from dataclasses import dataclass, field, fields
from pathlib import Path
import math
import os
from typing import Mapping

ROOT = Path(__file__).resolve().parents[1]

@dataclass(frozen=True)
class Settings:
    model_repository: str = "Horizon-Labs/prompt-injection-guard-base"
    model_path: Path = ROOT / "data/models/horizon"
    device: str = "cpu"
    model_window_tokens: int = 512
    model_overlap_tokens: int = 64
    model_load_timeout_seconds: int = 180
    inference_timeout_seconds: int = 90
    request_timeout_seconds: int = 120
    cpu_threads: int = 4
    keyring_service: str = "input-guardrails/vault/v1"
    nlp_model: str = "en_core_web_sm"
    language: str = "en"
    phone_region: str = "IN"
    person_threshold: float = 0.45
    ambiguous_person_threshold: float = 0.95
    ambiguous_names: tuple[str, ...] = ("mark", "grace", "will")
    ens_suffixes: tuple[str, ...] = ("eth",)
    # Stage-3 NER backend: Gravitee BERT by default; spacy and gliner remain available.
    # person_threshold is the score cut-off for every mapped NER label.
    ner_backend: str = "hf_token"
    ner_model_path: Path = ROOT / "data/models/gravitee-bert-small-pii"
    ner_labels: tuple[str, ...] = ("name", "first_name", "last_name", "email", "phone_number",
                                   "street_address", "date_of_birth", "iban", "credit_card_number",
                                   "api_key", "password")
    ner_window_overlap: int = 64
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
    # Ask the user to confirm a USER prompt when it holds this many consecutive BIP-39 words
    # (12+ consecutive words are blocked outright). A count of words anywhere in the text
    # fired on most long benign prompts, because the wordlist contains everyday English.
    seed_review_min_run: int = 8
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
        for name in ("model_path", "database_path", "log_path", "ner_model_path"):
            object.__setattr__(self, name, Path(getattr(self, name)))
        if self.ner_backend not in {"spacy", "hf_token", "gliner"}:
            raise ValueError("INVALID_NER_BACKEND")
        if not self.ner_labels or any(not isinstance(x, str) or not x.strip() for x in self.ner_labels):
            raise ValueError("INVALID_NER_LABELS")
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
        for name in ("model_path", "model_repository", "database_path", "log_path", "device", "nlp_model",
                     "ner_backend", "ner_model_path"):
            value = os.environ.get("INPUT_GUARDRAILS_" + name.upper())
            if value is not None:
                overrides[name] = Path(value) if name.endswith("_path") else value
        labels = os.environ.get("INPUT_GUARDRAILS_NER_LABELS")
        if labels is not None:
            overrides["ner_labels"] = tuple(x.strip() for x in labels.split(",") if x.strip())
        threshold = os.environ.get("INPUT_GUARDRAILS_NER_THRESHOLD")
        if threshold is not None:
            value = float(threshold)
            overrides["person_threshold"] = value
            # The stricter threshold for ambiguous first names must never fall below the base one.
            overrides["ambiguous_person_threshold"] = max(value, cls.ambiguous_person_threshold)
        ambiguous = os.environ.get("INPUT_GUARDRAILS_NER_AMBIGUOUS_THRESHOLD")
        if ambiguous is not None:
            overrides["ambiguous_person_threshold"] = float(ambiguous)
        return cls(**overrides)
