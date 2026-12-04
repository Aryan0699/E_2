"""BIO token-classification backend, e.g. gravitee-io/bert-small-pii-detection.

Implemented without ``transformers.pipeline`` so that long inputs are covered by
overlapping windows instead of being silently truncated at 512 tokens.
Aggregation is word-level "first": a word takes the label of its first
sub-token; consecutive B-/I- words of the same type form one span whose score
is the mean of its word scores.
"""
from input_guardrails.core.enums import Category
from input_guardrails.core.exceptions import DependencyUnavailable

from . import NerSpan
from .chunking import merge_spans, windows

LABEL_MAP = {
    "PERSON": Category.PERSON_NAME,
    "EMAIL_ADDRESS": Category.EMAIL_ID,
    "PHONE_NUMBER": Category.PHONE_NUMBER,
}


class HfTokenClassBackend:
    name = "hf_token"
    label_map = LABEL_MAP

    def __init__(self, settings):
        self.settings = settings
        self.model_id = str(settings.ner_model_path)
        try:
            import torch
            from transformers import AutoModelForTokenClassification, AutoTokenizer
        except ImportError:
            raise DependencyUnavailable('ENTITY_DEPENDENCY_UNAVAILABLE') from None
        try:
            self._torch = torch
            self._tok = AutoTokenizer.from_pretrained(settings.ner_model_path, local_files_only=True)
            self._model = AutoModelForTokenClassification.from_pretrained(
                settings.ner_model_path, local_files_only=True).eval()
        except Exception:
            raise DependencyUnavailable('LOCAL_NER_MODEL_UNAVAILABLE') from None
        if not getattr(self._tok, "is_fast", False):
            raise DependencyUnavailable('NER_FAST_TOKENIZER_REQUIRED')
        self._id2label = self._model.config.id2label
        limit = min(int(self._tok.model_max_length or 512), self._model.config.max_position_embeddings)
        self.window_tokens = limit - 2          # room for [CLS] and [SEP]
        self.overlap = min(settings.ner_window_overlap, self.window_tokens // 4)

    def predict(self, text: str) -> list[NerSpan]:
        enc = self._tok(text, add_special_tokens=False, return_offsets_mapping=True,
                        truncation=False, verbose=False)
        ids, offsets, word_ids = enc["input_ids"], enc["offset_mapping"], enc.word_ids()
        if not ids:
            return []
        best: list[tuple[int, int, float] | None] = [None] * len(ids)   # (centrality, label_id, prob)
        cls, sep = self._tok.cls_token_id, self._tok.sep_token_id
        with self._torch.inference_mode():
            for start, end in windows(len(ids), self.window_tokens, self.overlap):
                inp = self._torch.tensor([[cls] + ids[start:end] + [sep]])
                probs = self._model(input_ids=inp).logits[0, 1:-1].softmax(-1)
                conf, lab = probs.max(-1)
                for k, i in enumerate(range(start, end)):
                    centrality = min(i - start, end - 1 - i)
                    if best[i] is None or centrality > best[i][0]:
                        best[i] = (centrality, int(lab[k]), float(conf[k]))
        # word-level "first" aggregation
        words: list[tuple[int, int, str, float]] = []      # (char_start, char_end, tag, score)
        last_word = None
        for i, w in enumerate(word_ids):
            s, e = offsets[i]
            if w is None or s == e:
                continue
            if w == last_word:
                words[-1] = (words[-1][0], e, words[-1][2], words[-1][3])
                continue
            last_word = w
            _, lab, prob = best[i]
            words.append((s, e, self._id2label[lab], prob))
        spans, cur = [], None    # cur = [start, end, type, [scores]]
        for s, e, tag, prob in words:
            prefix, _, etype = tag.partition("-")
            if tag == "O" or not etype:
                if cur:
                    spans.append(cur)
                cur = None
                continue
            if prefix == "I" and cur and cur[2] == etype:
                cur[1] = e
                cur[3].append(prob)
            else:
                if cur:
                    spans.append(cur)
                cur = [s, e, etype, [prob]]
        if cur:
            spans.append(cur)
        return merge_spans([NerSpan(s, e, t, sum(p) / len(p)) for s, e, t, p in spans])
