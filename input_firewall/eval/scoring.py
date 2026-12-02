"""In-process, recording versions of the Stage-3 detector and Stage-4 classifier.

``RecordingClassifier`` re-implements PromptGuardClassifier's windowing exactly
(same tokenizer call, window, stride, window limit) but runs in-process and keeps
every per-view, per-window score so thresholds can be swept offline.
``check_equivalence`` proves on real inputs that it returns the same max score as
the production spawned-process classifier.
"""
import math
from time import perf_counter

from input_guardrails.core.exceptions import GuardrailError


class RecordingClassifier:
    def __init__(self, settings, model_path=None):
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer
        self.settings = settings
        torch.set_num_threads(settings.cpu_threads)
        path = model_path or settings.model_path
        self._torch = torch
        self.tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True)
        self.model = AutoModelForSequenceClassification.from_pretrained(path, local_files_only=True).eval()
        labels = {int(i): str(v).upper() for i, v in self.model.config.id2label.items()}
        # Prompt Guard: index 1 = MALICIOUS. protectai-style models: find the injection label.
        self.malicious_index = next((i for i, v in labels.items() if v in ("MALICIOUS", "INJECTION", "LABEL_1")), 1)
        window = min(settings.model_window_tokens, self.model.config.max_position_embeddings)
        self.window = window
        self.capacity = window - self.tokenizer.num_special_tokens_to_add(pair=False)
        self.overlap = settings.model_overlap_tokens
        self.version = str(path)
        self.calls = []          # one entry per predict_many: list of views -> list of window scores
        self.seconds = 0.0

    def load(self):
        pass

    def close(self):
        pass

    def predict(self, text):
        return self.predict_many((text,))

    def predict_many(self, texts):
        started = perf_counter()
        try:
            windows, owners = [], []
            for v, text in enumerate(texts):
                ids = self.tokenizer(text, add_special_tokens=False, truncation=False,
                                     return_attention_mask=False, verbose=False)["input_ids"]
                expected = 1 + math.ceil(max(0, len(ids) - self.capacity) / (self.capacity - self.overlap))
                if len(windows) + expected > self.settings.max_model_windows:
                    self.calls.append({"views": len(texts), "error": "MODEL_WINDOW_LIMIT"})
                    raise GuardrailError("MODEL_WINDOW_LIMIT")
                enc = self.tokenizer(text, truncation=True, max_length=self.window, stride=self.overlap,
                                     return_overflowing_tokens=True, return_attention_mask=False, verbose=False)
                windows.extend(enc["input_ids"])
                owners.extend([v] * len(enc["input_ids"]))
            per_view = [[] for _ in texts]
            with self._torch.inference_mode():
                for ids, v in zip(windows, owners):
                    t = self._torch.tensor([ids])
                    logits = self.model(input_ids=t, attention_mask=self._torch.ones_like(t)).logits
                    per_view[v].append(float(self._torch.softmax(logits.double(), -1)[0, self.malicious_index]))
            self.calls.append({"views": len(texts), "view_chars": [len(t) for t in texts],
                               "window_scores": [[s for s in w] for w in per_view]})
            return max((max(w) for w in per_view if w), default=0.0)
        finally:
            self.seconds += perf_counter() - started


class RecordingDetector:
    """Wraps PresidioDetector; records time and every raw NER span of each detect()."""

    def __init__(self, detector):
        self.inner = detector
        self.seconds = 0.0
        self.raw = []

    def detect(self, text, *, user_id):
        started = perf_counter()
        try:
            spans, raw = self.inner.detect_with_raw(text, user_id=user_id)
            self.raw.append([(r.start, r.end, r.label, round(r.score, 4)) for r in raw])
            return spans
        finally:
            self.seconds += perf_counter() - started


def check_equivalence(settings, texts):
    """Max |score difference| between RecordingClassifier and the production classifier."""
    from input_guardrails.adapters.injection_classifier.prompt_guard_classifier import PromptGuardClassifier
    rec, prod = RecordingClassifier(settings), PromptGuardClassifier(settings)
    try:
        prod.load()
        return max(abs(rec.predict_many((t,)) - prod.predict_many((t,))) for t in texts)
    finally:
        prod.close()
