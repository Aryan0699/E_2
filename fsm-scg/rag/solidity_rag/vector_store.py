"""Pinecone-backed dense vector store for AST/documentation chunks.

Credentials are read only from the environment (optionally populated from a
``.env`` file) and are never logged or echoed.
"""
from __future__ import annotations

import contextvars

import json
import logging
import os
import random
import time
from collections.abc import Callable, Iterable, Sequence
from typing import Any, TypeVar

from pinecone import Pinecone, ServerlessSpec
from pinecone.exceptions import NotFoundException, PineconeApiException

from .util import ROOT

log = logging.getLogger(__name__)
T = TypeVar("T")

# Pinecone hard limits (serverless): 40 KB metadata/record, 2 MB/upsert request,
# 1000 ids per fetch/delete request, 512-char ASCII record ids.
MAX_METADATA_BYTES = 40_000
UPSERT_BATCH = 100
ID_BATCH = 1000
_RETRYABLE_STATUS = {429, 500, 502, 503, 504}
_JSON_FIELD_PREFIX = "__json__"


class VectorStoreError(RuntimeError):
    pass


# A key for the current job or index build only (the user's own, sent by core per request). Takes precedence over
# the environment and is never written anywhere.
PINECONE_KEY: "contextvars.ContextVar[str | None]" = contextvars.ContextVar("pinecone_key", default=None)


def load_api_key() -> str:
    override = PINECONE_KEY.get()
    if override:
        return override
    try:
        from dotenv import load_dotenv
        load_dotenv(ROOT / ".env", override=False)
        load_dotenv(ROOT.parent / ".env", override=False)
    except ImportError:  # python-dotenv is optional at runtime
        pass
    key = os.environ.get("PINECONE_API_KEY", "").strip()
    if not key:
        raise VectorStoreError("PINECONE_API_KEY is not set (environment or .env).")
    return key


def with_retries(operation: Callable[[], T], what: str, attempts: int = 5, base_delay: float = 1.0) -> T:
    """Retry transient failures (rate limits, 5xx, network) with jittered exponential backoff."""
    for attempt in range(1, attempts + 1):
        try:
            return operation()
        except PineconeApiException as error:
            status = getattr(error, "status", None)
            if status not in _RETRYABLE_STATUS or attempt == attempts:
                raise VectorStoreError(f"Pinecone {what} failed (HTTP {status}).") from error
        except (ConnectionError, TimeoutError, OSError) as error:
            if attempt == attempts:
                raise VectorStoreError(f"Pinecone {what} failed: {type(error).__name__}.") from error
        delay = base_delay * 2 ** (attempt - 1) + random.uniform(0, 0.5)
        log.warning("Pinecone %s: transient failure, retry %d/%d in %.1fs", what, attempt, attempts - 1, delay)
        time.sleep(delay)
    raise AssertionError("unreachable")


# --- metadata codec ---------------------------------------------------------
# Pinecone metadata values must be str/number/bool/list[str]; null is rejected.
# Nulls are omitted and restored from the chunk schema; anything else that does
# not fit (e.g. nested dicts) is JSON-encoded under a prefixed key.

def encode_metadata(chunk: dict[str, Any]) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    for key, value in chunk.items():
        if value is None:
            continue
        if isinstance(value, (str, bool, int, float)):
            metadata[key] = value
        elif isinstance(value, list) and all(isinstance(item, str) for item in value):
            metadata[key] = value
        else:
            metadata[_JSON_FIELD_PREFIX + key] = json.dumps(value, ensure_ascii=False)
    metadata["__null_fields__"] = [key for key, value in chunk.items() if value is None]
    size = len(json.dumps(metadata, ensure_ascii=False).encode("utf-8"))
    if size > MAX_METADATA_BYTES and isinstance(metadata.get("content"), str):
        # Very large AST units: keep the head of the source in Pinecone and flag it. The retriever
        # hydrates the full, untruncated chunk from the local corpus by chunk_id.
        overflow = size - MAX_METADATA_BYTES + 512
        raw = metadata["content"].encode("utf-8")
        metadata["content"] = raw[: max(0, len(raw) - overflow)].decode("utf-8", errors="ignore")
        metadata["content_truncated_in_store"] = True
        size = len(json.dumps(metadata, ensure_ascii=False).encode("utf-8"))
    if size > MAX_METADATA_BYTES:
        raise VectorStoreError(f"Chunk {chunk.get('chunk_id')} metadata is {size} bytes (> {MAX_METADATA_BYTES}).")
    return metadata


def decode_metadata(metadata: dict[str, Any] | None) -> dict[str, Any]:
    metadata = dict(metadata or {})
    chunk: dict[str, Any] = {key: None for key in metadata.pop("__null_fields__", [])}
    for key, value in metadata.items():
        if key.startswith(_JSON_FIELD_PREFIX):
            chunk[key[len(_JSON_FIELD_PREFIX):]] = json.loads(value)
        elif isinstance(value, float) and value.is_integer() and key not in {"score"}:
            chunk[key] = int(value)  # Pinecone returns all numbers as floats
        else:
            chunk[key] = value
    return chunk


def _batched(items: Sequence[T], size: int) -> Iterable[Sequence[T]]:
    for start in range(0, len(items), size):
        yield items[start:start + size]


class PineconeStore:
    def __init__(self, index_name: str, namespace: str, dimension: int, metric: str = "cosine",
                 cloud: str = "aws", region: str = "us-east-1"):
        self.index_name, self.namespace = index_name, namespace
        self.dimension, self.metric = dimension, metric
        self.cloud, self.region = cloud, region
        self.pc = Pinecone(api_key=load_api_key())
        self._index = None

    @classmethod
    def from_config(cls, config: dict[str, Any], dimension: int) -> "PineconeStore":
        pc = config.get("pinecone", {})
        return cls(pc["index_name"], pc.get("namespace", "__default__"), dimension,
                   pc.get("metric", "cosine"), pc.get("cloud", "aws"), pc.get("region", "us-east-1"))

    # --- index lifecycle ---------------------------------------------------
    def _describe(self):
        try:
            return with_retries(lambda: self.pc.describe_index(self.index_name), "describe_index")
        except VectorStoreError as error:
            if isinstance(error.__cause__, NotFoundException):
                return None
            raise

    def ensure_index(self, recreate_on_mismatch: bool = False) -> None:
        """Create the index if absent; verify dimension/metric if present."""
        description = self._describe()
        if description is not None:
            dimension, metric = int(description.dimension), str(description.metric)
            if dimension != self.dimension or metric != self.metric:
                message = (f"Pinecone index '{self.index_name}' has dimension={dimension}, metric={metric}; "
                           f"expected dimension={self.dimension}, metric={self.metric}.")
                if not recreate_on_mismatch:
                    raise VectorStoreError(message + " Re-run build_index with --rebuild to recreate it.")
                log.warning("%s Deleting and recreating.", message)
                with_retries(lambda: self.pc.delete_index(self.index_name), "delete_index")
                self._wait(lambda: self._describe() is None, "index deletion")
                description = None
        if description is None:
            log.info("Creating Pinecone index '%s' (dim=%d, %s).", self.index_name, self.dimension, self.metric)
            with_retries(lambda: self.pc.create_index(
                name=self.index_name, dimension=self.dimension, metric=self.metric,
                spec=ServerlessSpec(cloud=self.cloud, region=self.region), deletion_protection="disabled",
            ), "create_index")
        self._wait(self._is_ready, "index readiness")
        self._index = None

    def _is_ready(self) -> bool:
        description = self._describe()
        if description is None:
            return False
        status = description.status
        return bool(status.get("ready") if isinstance(status, dict) else getattr(status, "ready", False))

    @staticmethod
    def _wait(predicate: Callable[[], bool], what: str, timeout: float = 300.0) -> None:
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                raise VectorStoreError(f"Timed out waiting for Pinecone {what}.")
            time.sleep(2)

    @property
    def index(self):
        if self._index is None:
            description = self._describe()
            if description is None:
                raise VectorStoreError(f"Pinecone index '{self.index_name}' does not exist; run scripts.build_index.")
            if int(description.dimension) != self.dimension:
                raise VectorStoreError(f"Pinecone index dimension {description.dimension} != embedding dimension "
                                       f"{self.dimension}; rebuild the index.")
            self._index = self.pc.Index(host=description.host)
        return self._index

    # --- data operations ---------------------------------------------------
    def namespace_count(self) -> int:
        stats = with_retries(lambda: self.index.describe_index_stats(), "describe_index_stats")
        namespaces = stats.namespaces or {}
        entry = namespaces.get(self.namespace)
        if entry is None:
            return 0
        count = entry.get("vector_count") if isinstance(entry, dict) else getattr(entry, "vector_count", 0)
        return int(count or 0)

    def upsert_chunks(self, chunks: Sequence[dict[str, Any]], vectors: Sequence[Sequence[float]]) -> int:
        if len(chunks) != len(vectors):
            raise ValueError("chunks and vectors differ in length")
        records = []
        for chunk, vector in zip(chunks, vectors):
            if len(vector) != self.dimension:
                raise VectorStoreError(f"Vector for {chunk['chunk_id']} has dimension {len(vector)}, expected {self.dimension}.")
            records.append({"id": chunk["chunk_id"], "values": [float(x) for x in vector], "metadata": encode_metadata(chunk)})
        for batch in _batched(records, UPSERT_BATCH):
            with_retries(lambda batch=batch: self.index.upsert(vectors=list(batch), namespace=self.namespace), "upsert")
        return len(records)

    def wait_for_count(self, expected: int, timeout: float = 120.0) -> None:
        """Pinecone is eventually consistent; block until the namespace reflects the upsert."""
        self._wait(lambda: self.namespace_count() >= expected, f"{expected} vectors to become visible", timeout)

    def query(self, vector: Sequence[float], top_k: int, metadata_filter: dict[str, Any] | None = None) -> list[tuple[dict[str, Any], float]]:
        response = with_retries(lambda: self.index.query(
            vector=list(vector), top_k=top_k, namespace=self.namespace, filter=metadata_filter or None,
            include_metadata=True, include_values=False,
        ), "query")
        return [(decode_metadata(match.metadata), float(match.score)) for match in response.matches]

    def fetch(self, ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        found: dict[str, dict[str, Any]] = {}
        for batch in _batched(list(ids), ID_BATCH):
            response = with_retries(lambda batch=batch: self.index.fetch(ids=list(batch), namespace=self.namespace), "fetch")
            for record_id, record in (response.vectors or {}).items():
                found[record_id] = decode_metadata(record.metadata)
        return found

    def delete(self, ids: Sequence[str] | None = None, metadata_filter: dict[str, Any] | None = None) -> None:
        if ids:
            for batch in _batched(list(ids), ID_BATCH):
                with_retries(lambda batch=batch: self.index.delete(ids=list(batch), namespace=self.namespace), "delete")
        elif metadata_filter:
            with_retries(lambda: self.index.delete(filter=metadata_filter, namespace=self.namespace), "delete")
        else:
            raise ValueError("delete requires ids or metadata_filter; use delete_namespace() to clear everything")

    def delete_namespace(self) -> None:
        try:
            with_retries(lambda: self.index.delete(delete_all=True, namespace=self.namespace), "delete_all")
        except VectorStoreError as error:
            if not isinstance(error.__cause__, NotFoundException):  # namespace absent is fine
                raise
        self._wait(lambda: self.namespace_count() == 0, "namespace clear")
