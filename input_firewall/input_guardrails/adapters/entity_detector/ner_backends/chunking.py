"""Sliding windows for NER models with a bounded context.

Hugging Face token classifiers silently truncate at ``model_max_length`` and
GLiNER truncates at ``max_len`` words, so PII near the end of a long PDF or web
page would be dropped without these helpers.
"""
import re

from . import NerSpan

_WORD = re.compile(r"\S+")


def windows(n_units: int, size: int, overlap: int) -> list[tuple[int, int]]:
    """Return [start, end) windows over ``n_units`` covering every unit."""
    if size <= 0 or not 0 <= overlap < size:
        raise ValueError("INVALID_WINDOW")
    if n_units <= size:
        return [(0, n_units)] if n_units else []
    step = size - overlap
    out, start = [], 0
    while True:
        end = min(start + size, n_units)
        out.append((start, end))
        if end == n_units:
            return out
        start += step


def word_spans(text: str) -> list[tuple[int, int]]:
    return [(m.start(), m.end()) for m in _WORD.finditer(text)]


def merge_spans(spans: list[NerSpan]) -> list[NerSpan]:
    """Deduplicate spans found by overlapping windows, keeping the best score."""
    best: dict[tuple[int, int, str], NerSpan] = {}
    for span in spans:
        key = (span.start, span.end, span.label)
        if key not in best or span.score > best[key].score:
            best[key] = span
    return sorted(best.values(), key=lambda s: (s.start, s.end))
