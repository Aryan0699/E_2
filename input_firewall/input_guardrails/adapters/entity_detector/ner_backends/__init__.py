"""Pluggable NER backends for Stage 3.

A backend only proposes raw spans with their model label and score. Thresholds,
the non-person allowlist and the mapping to ``Category`` are applied by the
entity detector so every backend is judged under identical rules.
"""
from dataclasses import dataclass
from typing import Protocol

from input_guardrails.core.enums import Category


@dataclass(frozen=True)
class NerSpan:
    start: int
    end: int
    label: str          # model's own label, e.g. "PERSON", "first_name"
    score: float


class NerBackend(Protocol):
    name: str
    model_id: str
    label_map: dict[str, Category]

    def predict(self, text: str) -> list[NerSpan]: ...


BACKENDS = ("spacy", "hf_token", "gliner")


def build_ner_backend(settings) -> NerBackend:
    backend = settings.ner_backend
    if backend == "spacy":
        from .spacy_backend import SpacyPresidioBackend
        return SpacyPresidioBackend(settings)
    if backend == "hf_token":
        from .hf_token_backend import HfTokenClassBackend
        return HfTokenClassBackend(settings)
    if backend == "gliner":
        from .gliner_backend import GlinerBackend
        return GlinerBackend(settings)
    raise ValueError("INVALID_NER_BACKEND")


def fingerprint(backend, settings) -> dict:
    """What NER model is actually loaded: backend, model, weights hash, thresholds.

    Logged once at worker start so an operator can confirm which model the running
    system uses (compare the hash with the one in eval/results/<run>/env.json).
    """
    import hashlib
    from pathlib import Path
    info = {"backend": backend.name, "model": backend.model_id,
            "threshold": settings.person_threshold,
            "ambiguous_threshold": settings.ambiguous_person_threshold}
    if backend.name == "spacy":
        try:
            import spacy
            info["model_version"] = spacy.load(settings.nlp_model).meta.get("version")
        except Exception:
            pass
        return info
    path = Path(backend.model_id)
    weights = next((path / n for n in ("model.safetensors", "pytorch_model.bin") if (path / n).is_file()), None)
    if weights is not None:
        with weights.open("rb") as stream:
            info["weights_sha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
    return info
