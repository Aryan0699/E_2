"""Metrics deliberately separated from retrieval and generation execution."""
from math import log2
from typing import Any


def retrieval_metrics(retrieved_ids: list[str], relevant_ids: set[str], essential_ids: set[str], grades: dict[str, int], k: int, retrieved_sources: list[str] | None = None, relevant_sources: set[str] | None = None, retrieved_documents: list[str] | None = None) -> dict[str, float]:
    hits = [chunk_id for chunk_id in retrieved_ids[:k] if chunk_id in relevant_ids]
    precision = len(hits) / k if k else 0.0
    recall = len(hits) / len(relevant_ids) if relevant_ids else 0.0
    essential_hits = len(set(retrieved_ids[:k]) & essential_ids)
    essential_recall = essential_hits / len(essential_ids) if essential_ids else 0.0
    first = next((rank for rank, chunk_id in enumerate(retrieved_ids[:k], 1) if chunk_id in relevant_ids), None)
    mrr = 1 / first if first else 0.0
    gains = [(2 ** grades.get(chunk_id, 0) - 1) / log2(rank + 1) for rank, chunk_id in enumerate(retrieved_ids[:k], 1)]
    ideal = sorted(grades.values(), reverse=True)[:k]
    ideal_dcg = sum((2 ** grade - 1) / log2(rank + 1) for rank, grade in enumerate(ideal, 1))
    sources = (retrieved_sources or [])[:k]
