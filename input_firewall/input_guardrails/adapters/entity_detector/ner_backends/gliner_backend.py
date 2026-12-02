"""Span-based GLiNER backend, e.g. gravitee-io/gliner-pii-detection.

GLiNER truncates input at ``max_len`` words (384 for this model), so long text
is split into overlapping word windows. The labels passed to the model are a
setting because GLiNER is open-vocabulary: the label prompt itself changes
recall and is evaluated as a variable.
"""
import json

from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable

from . import NerSpan
from .chunking import merge_spans, windows, word_spans

# Raw spans below this score are never useful (threshold sweeps start at 0.3)
# and only add noise to the raw-score logs.
RAW_SCORE_FLOOR = 0.2

LABEL_MAP = {
    "name": Category.PERSON_NAME,
    "first_name": Category.PERSON_NAME,
    "last_name": Category.PERSON_NAME,
    "person": Category.PERSON_NAME,
    "email": Category.EMAIL_ID,
    "phone_number": Category.PHONE_NUMBER,
    "phone number": Category.PHONE_NUMBER,
}


class GlinerBackend:
    name = "gliner"
    label_map = LABEL_MAP

    def __init__(self, settings):
        self.settings = settings
        self.model_id = str(settings.ner_model_path)
        self.labels = list(settings.ner_labels)
        try:
            from gliner import GLiNER
        except ImportError:
            raise DependencyUnavailable('ENTITY_DEPENDENCY_UNAVAILABLE') from None
        try:
            self._model = GLiNER.from_pretrained(str(settings.ner_model_path), local_files_only=True,
                                                 load_tokenizer=True).eval()
            cfg = json.loads((settings.ner_model_path / "gliner_config.json").read_text())
        except Exception:
            raise DependencyUnavailable('LOCAL_NER_MODEL_UNAVAILABLE') from None
        # Leave headroom: the label prompt and sub-word splitting share the encoder window.
        self.window_words = max(32, int(cfg.get("max_len", 384)) - 84)
        self.overlap = min(settings.ner_window_overlap, self.window_words // 4)

    def predict(self, text: str) -> list[NerSpan]:
        words = word_spans(text)
        out = []
        for ws, we in windows(len(words), self.window_words, self.overlap):
            base = words[ws][0]
            chunk = text[base:words[we - 1][1]]
            for ent in self._model.predict_entities(chunk, self.labels, threshold=RAW_SCORE_FLOOR, flat_ner=True):
                out.append(NerSpan(base + ent["start"], base + ent["end"], ent["label"], float(ent["score"])))
        return merge_spans(out)
