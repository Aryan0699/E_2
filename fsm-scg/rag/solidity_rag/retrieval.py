import json
import pickle
import re
import time
from pathlib import Path
from typing import Any

from rank_bm25 import BM25Okapi

from .util import ROOT, load_yaml, stable_hash, write_json
from .vector_store import PineconeStore

# Only chunks carrying full provenance from a configured corpus source are indexed.
_REQUIRED_FIELDS = ("chunk_id", "content", "content_hash", "source_url", "source_type", "chunking_method")


def tokenize(text: str) -> list[str]:
    """Keep exact Solidity/EIP identifiers intact while also retaining casefolded terms."""
    return re.findall(r"(?:eip|erc)-\d+|\d+\.\d+\.\d+|[a-z_][a-z0-9_]*", text.lower())


def _chunks() -> list[dict[str, Any]]:
    path = ROOT / "data" / "processed" / "chunks.jsonl"
    if not path.exists():
        raise FileNotFoundError("Corpus has not been ingested; run scripts.ingest first.")
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _embedder(config: dict[str, Any]):
    import os
    # Reduces CUDA fragmentation on small GPUs; must be set before CUDA initialises. User value wins.
    if os.name != "nt":  # unsupported by PyTorch on Windows
        os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    import torch
    from sentence_transformers import SentenceTransformer
    cuda = torch.cuda.is_available()
    # fp16 halves weight/activation memory on small GPUs (e.g. 6 GB laptop cards); CPU stays fp32.
    model = SentenceTransformer(config["embedding_model"], device="cuda" if cuda else "cpu",
                                model_kwargs={"torch_dtype": torch.float16} if cuda else {},
                                processor_kwargs={"padding_side": "left"})
    if config.get("embedding_max_seq_length"):
        model.max_seq_length = int(config["embedding_max_seq_length"])
    dimension_of = getattr(model, "get_embedding_dimension", None) or model.get_sentence_embedding_dimension
    expected, actual = config.get("embedding_dimension"), dimension_of()
    if expected and actual != int(expected):
        raise RuntimeError(f"{config['embedding_model']} produces {actual}-d vectors but config expects {expected}.")
    return model


def _encode_documents(model, texts: list[str], batch_size: int):
    """Encode, halving the batch size on CUDA out-of-memory instead of crashing."""
    import numpy as np
    import torch
    while True:
        try:
            vectors = model.encode(texts, normalize_embeddings=True, batch_size=batch_size,
                                   convert_to_numpy=True, show_progress_bar=True)
            return np.asarray(vectors, dtype=np.float32)
        except (torch.cuda.OutOfMemoryError, RuntimeError) as error:
            if not isinstance(error, torch.cuda.OutOfMemoryError) and "out of memory" not in str(error):
                raise
            torch.cuda.empty_cache()
            if batch_size == 1:
                raise RuntimeError("Out of GPU memory even at batch size 1; lower embedding_max_seq_length.")
            batch_size //= 2
            print(f"CUDA out of memory; retrying with embedding batch size {batch_size}.")


# Bump when document text formatting changes; forces a separate namespace and full re-embed.
DOCUMENT_FORMAT = "raw_content_v1"


def embedding_fingerprint(config: dict[str, Any]) -> str:
    """Identifies the vector space. Vectors with different fingerprints must never be mixed."""
    return stable_hash({"model": config["embedding_model"], "dimension": int(config["embedding_dimension"]),
                        "document_format": DOCUMENT_FORMAT, "normalized": True})[len("sha256:"):][:12]


def format_query(config: dict[str, Any], query: str) -> str:
    """Qwen3-Embedding query format: 'Instruct: {task}\\nQuery:{query}'."""
    return f"Instruct: {config['embedding_query_instruction']}\nQuery:{query}"


def format_document(chunk: dict[str, Any]) -> str:
    """Qwen3-Embedding documents take no instruction; embed the chunk text as-is."""
    return chunk["content"]


def _store(config: dict[str, Any], dimension: int) -> PineconeStore:
    """Namespace is suffixed with the embedding fingerprint, isolating each model's vectors."""
    pc = dict(config["pinecone"])
    pc["namespace"] = f"{pc.get('namespace', 'chunks')}__{embedding_fingerprint(config)}"
    return PineconeStore.from_config({**config, "pinecone": pc}, dimension=dimension)


def _allowed_source_prefixes() -> list[str]:
    corpus = ROOT / "configs" / "corpus.yaml"
    prefixes = [source["source_url"] for source in load_yaml(corpus).get("sources", [])] if corpus.exists() else []
    # Pilot manifests may give per-file URLs on another host for the same configured source.
    pilot = ROOT / "data" / "manifests" / "pilot_sources.json"
    if pilot.exists():
        data = json.loads(pilot.read_text(encoding="utf-8"))
        entries = data.get("sources", []) if isinstance(data, dict) else data
        for entry in entries if isinstance(entries, list) else []:
            if isinstance(entry, dict):
                prefixes += [entry[key] for key in ("url", "source_url") if isinstance(entry.get(key), str)]
    return prefixes


# Documentation windows shorter than this are page-title / "Edit on GitHub" stubs or bare
# event lists with no retrievable meaning. Solidity AST chunks are exempt (a one-line error
# declaration is a legitimate unit).
MIN_TEXT_CHUNK_WORDS = 12
# Solidity chunks that are only the repeated file preamble (pragma/imports) plus an SPDX or
# "last updated" line carry no declaration. ~450 such stubs ranked highly for unrelated queries.
# Long NatSpec doc-comment chunks are kept.
MIN_SOLIDITY_BODY_CHARS = 150
_BOILERPLATE = re.compile(r"^\s*(?://\s*File preamble|pragma\s|import\s|//\s*SPDX-License-Identifier|//\s*OpenZeppelin Contracts|$)")


_COMMENTS = re.compile(r"/\*.*?\*/|//[^\n]*", re.S)
_HAS_CODE = re.compile(r"\b(function|contract|interface|library|event|error|struct|enum|modifier|mapping|constructor|using|type)\b|[;{}]")


def solidity_body(content: str) -> str:
    """Chunk text minus the shared preamble/boilerplate lines."""
    return "\n".join(line for line in content.splitlines() if not _BOILERPLATE.match(line))


def _indexable(chunks: list[dict[str, Any]], allowed_prefixes: list[str]) -> list[dict[str, Any]]:
    """Drop chunks lacking provenance, empty/stub content, duplicates, or from unconfigured sources."""
    seen, kept = set(), []
    for chunk in chunks:
        if any(not chunk.get(field) for field in _REQUIRED_FIELDS) or not chunk["content"].strip():
            continue
        if chunk.get("language") != "solidity" and len(chunk["content"].split()) < MIN_TEXT_CHUNK_WORDS:
            continue
        # Declarations (marked by the AST chunker) are always kept, however short: a one-line
        # error/event/state variable is a legitimate unit. Only declaration-less stubs are dropped.
        if chunk.get("language") == "solidity" and "// AST context:" not in chunk["content"]:
            body = solidity_body(chunk["content"]).strip()
            if len(body) < MIN_SOLIDITY_BODY_CHARS and not _HAS_CODE.search(_COMMENTS.sub("", body)):
                continue
        if allowed_prefixes and not any(chunk["source_url"].startswith(prefix) for prefix in allowed_prefixes):
            continue
        if chunk["chunk_id"] in seen:
            continue
        seen.add(chunk["chunk_id"])
        kept.append(chunk)
    return kept


def _cached_document_vectors(config: dict[str, Any], chunks: list[dict[str, Any]], fingerprint: str, index_dir: Path):
    """Embed every chunk with the configured model, caching locally so a failed upload need not re-embed.

    The cache is keyed by embedding fingerprint *and* the exact ordered chunk hashes, so vectors from a
    different model, format or corpus can never be reused.
    """
    import numpy as np
    key = stable_hash({"fingerprint": fingerprint, "chunks": [chunk["content_hash"] for chunk in chunks]})
    path = index_dir / f"embeddings_{fingerprint}.npz"
    if path.exists():
        cached = np.load(path, allow_pickle=False)
        if str(cached["key"]) == key and cached["vectors"].shape[0] == len(chunks):
            print(f"Reusing cached {fingerprint} embeddings for {len(chunks)} chunks.")
            return cached["vectors"]
    model = _embedder(config)
    vectors = _encode_documents(model, [format_document(chunk) for chunk in chunks],
                                int(config.get("embedding_batch_size", 8)))
    del model
    np.savez(path, key=np.array(key), vectors=vectors)
    return vectors


def build_index(config_path: str | Path, rebuild: bool = False) -> dict[str, Any]:
    config = load_yaml(config_path)
    raw = _chunks()
    chunks = _indexable(raw, _allowed_source_prefixes())
    if len(chunks) != len(raw):
        print(f"Skipped {len(raw) - len(chunks)} chunk(s): missing provenance, empty, duplicate, or unconfigured source.")
    if not chunks:
        raise ValueError("Refusing to build an empty index.")
    corpus_hash = stable_hash([chunk["content_hash"] for chunk in chunks])
    index_dir = ROOT / "data" / "index"
    index_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = ROOT / "data" / "manifests" / "index_manifest.json"
    if manifest_path.exists() and not rebuild:
        old = json.loads(manifest_path.read_text(encoding="utf-8"))
        if old.get("corpus_hash") != corpus_hash or old.get("vector_store") != "pinecone" \
                or old.get("embedding_fingerprint") != embedding_fingerprint(config):
            raise RuntimeError("Index is stale for this corpus/model/store. Re-run with --rebuild.")
        return old
    fingerprint = embedding_fingerprint(config)
    # Validate credentials and the index *before* minutes of embedding work.
    store = _store(config, dimension=int(config["embedding_dimension"]))
    store.ensure_index(recreate_on_mismatch=rebuild)
    vectors = _cached_document_vectors(config, chunks, fingerprint, index_dir)
    if vectors.shape[1] != int(config["embedding_dimension"]):
        raise RuntimeError(f"Embeddings are {vectors.shape[1]}-d; config expects {config['embedding_dimension']}.")
    store.delete_namespace()  # full rebuild: no stale chunks survive
    store.upsert_chunks([{**chunk, "embedding_fingerprint": fingerprint} for chunk in chunks],
                        [vector.tolist() for vector in vectors])
    store.wait_for_count(len(chunks))
    with open(index_dir / "bm25.pkl", "wb") as handle:
        pickle.dump({"bm25": BM25Okapi([tokenize(chunk["content"]) for chunk in chunks]), "chunks": chunks}, handle)
    manifest = {
        "corpus_hash": corpus_hash, "chunk_count": len(chunks), "embedding_model": config["embedding_model"],
        "embedding_dimension": len(vectors[0]), "normalized": True, "embedding_fingerprint": fingerprint,
        "embedding_document_format": DOCUMENT_FORMAT, "embedding_query_instruction": config["embedding_query_instruction"], "vector_store": "pinecone",
        "similarity_metric": store.metric, "pinecone_index": store.index_name, "pinecone_namespace": store.namespace,
        "chunker": {
            "solidity": "tree_sitter_solidity_ast_declaration_v1",
            "documentation": {
                "method": "section_window_512_whitespace_v1",
                "size": config["chunk_size_tokens"],
                "overlap": config["chunk_overlap_tokens"],
            },
        },
        "bm25_tokenizer": "solidity_identifier_v1", "config_hash": stable_hash(config),
    }
    write_json(manifest_path, manifest)
    return manifest


def matches_filter(chunk: dict[str, Any], metadata_filter: dict[str, Any] | None) -> bool:
    """Local evaluator for Pinecone filter syntax so BM25 honours the same filter as dense search."""
    if not metadata_filter:
        return True
    for key, condition in metadata_filter.items():
        if key == "$and":
            if not all(matches_filter(chunk, sub) for sub in condition):
                return False
            continue
        if key == "$or":
            if not any(matches_filter(chunk, sub) for sub in condition):
                return False
            continue
        value = chunk.get(key)
        values = value if isinstance(value, list) else [value]
        for op, target in (condition if isinstance(condition, dict) else {"$eq": condition}).items():
            if op == "$eq": ok = target in values
            elif op == "$ne": ok = target not in values
            elif op == "$in": ok = any(v in target for v in values)
            elif op == "$nin": ok = not any(v in target for v in values)
            elif op == "$exists": ok = (value is not None) == bool(target)
            elif op in {"$gt", "$gte", "$lt", "$lte"}:
                ok = isinstance(value, (int, float)) and {
                    "$gt": value > target, "$gte": value >= target, "$lt": value < target, "$lte": value <= target}[op]
            else:
                raise ValueError(f"Unsupported filter operator: {op}")
            if not ok:
                return False
    return True


def rrf(rankings: list[list[dict[str, Any]]], k: int) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for ranking in rankings:
        for position, item in enumerate(ranking, 1):
            chunk_id = item["chunk_id"]
            target = merged.setdefault(chunk_id, {**item, "rrf_score": 0.0, "rank_sources": {}})
            target["rrf_score"] += 1 / (k + position)
            target["rank_sources"].update(item.get("rank_sources", {}))
    return sorted(merged.values(), key=lambda item: (-item["rrf_score"], item["chunk_id"]))


_SECTION_HEADER = re.compile(r"^\s*([A-Z][A-Za-z &/()-]{2,40}):\s*$")
_IDENTIFIER = re.compile(r"(?:EIP|ERC)[-_ ]?\d+|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][A-Z0-9_]{3,}\b")


def decompose_query(query: str, max_subqueries: int = 6, max_chars: int = 600) -> list[str]:
    """Split a long specification into focused sub-queries (deterministic, no LLM).

    One query per specification section (goal, actors/permissions, state machine, invariants, ...),
    plus one query made only of named standards/identifiers. A single 50-term query lets dense search
    match only the dominant topic; per-facet queries recover the rest (recall).
    """
    sections: list[tuple[str, list[str]]] = [("Goal", [])]
    for line in query.splitlines():
        header = _SECTION_HEADER.match(line)
        if header:
            sections.append((header.group(1), []))
        elif line.strip():
            sections[-1][1].append(line.strip())
    subqueries = [f"{name}: {' '.join(body)}"[:max_chars] for name, body in sections if body]
    identifiers = sorted(set(_IDENTIFIER.findall(query)))
    if identifiers:
        subqueries.append("Solidity implementation of " + ", ".join(identifiers)[:max_chars])
    unique = list(dict.fromkeys(subqueries))
    if len(unique) <= 1:
        return [query[:max_chars * 2]]
    return unique[:max_subqueries]


def cap_per_document(ranked: list[dict[str, Any]], top_k: int, per_document: int) -> list[dict[str, Any]]:
    """Take the top_k ranked chunks, at most `per_document` from any one document (duplicate control)."""
    selected, per_doc = [], {}
    for chunk in ranked:
        document = chunk.get("document_id") or chunk["chunk_id"]
        if per_doc.get(document, 0) >= per_document:
            continue
        selected.append(chunk)
        per_doc[document] = per_doc.get(document, 0) + 1
        if len(selected) >= top_k:
            break
    return selected


class Retriever:
    def __init__(self, config_path: str | Path):
        self.config = load_yaml(config_path)
        manifest_path = ROOT / "data" / "manifests" / "index_manifest.json"
        if not manifest_path.exists():
            raise FileNotFoundError("Index manifest missing; run scripts.build_index first.")
        self.manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if self.manifest.get("vector_store") != "pinecone":
            raise RuntimeError("Index manifest predates the Pinecone store; run scripts.build_index --rebuild.")
        self.fingerprint = embedding_fingerprint(self.config)
        if self.manifest.get("embedding_fingerprint") != self.fingerprint:
            raise RuntimeError("Index was built with a different embedding model/format; run scripts.build_index --rebuild.")
        with open(ROOT / "data" / "index" / "bm25.pkl", "rb") as handle:
            data = pickle.load(handle)
        self.bm25, self.chunks = data["bm25"], data["chunks"]
        current = _indexable(_chunks(), _allowed_source_prefixes())
        if stable_hash([chunk["content_hash"] for chunk in current]) != self.manifest["corpus_hash"]:
            raise RuntimeError("Index manifest does not match corpus; rebuild the index.")
        self.by_id = {chunk["chunk_id"]: chunk for chunk in self.chunks}
        self.store = _store(self.config, dimension=int(self.manifest["embedding_dimension"]))
        self.model = None
        self.embedding_load_ms = 0.0

    def retrieve_multi(self, query: str, top_k: int | None = None,
                       metadata_filter: dict[str, Any] | None = None) -> dict[str, Any]:
        """Phase 1 pipeline, no extra model (embedding model + BM25 only):
        full-spec hybrid (weighted) + hybrid per spec section -> RRF -> per-document cap -> top_k.

        The full-spec lists anchor the domain (precision); per-section lists add evidence for
        facets a single 50-term query misses (recall)."""
        cfg = self.config
        subqueries = decompose_query(query, int(cfg.get("max_subqueries", 6)))
        dense_n, bm25_n = int(cfg.get("multi_dense_candidates", 20)), int(cfg.get("multi_bm25_candidates", 20))
        rankings, dense_ms, sparse_ms = [], 0.0, 0.0
        full_dense, ms = self.dense(query, dense_n, metadata_filter); dense_ms += ms
        full_sparse, ms = self.sparse(query, bm25_n, metadata_filter); sparse_ms += ms
        rankings += [full_dense, full_sparse] * int(cfg.get("full_query_weight", 2))
        if len(subqueries) > 1:
            for subquery in subqueries:
                dense, ms = self.dense(subquery, dense_n, metadata_filter); dense_ms += ms; rankings.append(dense)
                sparse, ms = self.sparse(subquery, bm25_n, metadata_filter); sparse_ms += ms; rankings.append(sparse)
        started = time.perf_counter()
        fused = rrf(rankings, cfg["rrf_k"])
        chunks = cap_per_document(fused, top_k or cfg["top_k"], int(cfg.get("max_chunks_per_document", 2)))
        fusion_ms = (time.perf_counter() - started) * 1000
        return {"mode": "hybrid_multi", "query": query, "subqueries": subqueries, "chunks": chunks,
                "latency_ms": {"dense": dense_ms, "bm25": sparse_ms, "fusion": fusion_ms, "rerank": 0.0,
                               "embedding_model_load": self.embedding_load_ms, "reranker_model_load": 0.0}}

    def dense(self, query: str, limit: int, metadata_filter: dict[str, Any] | None = None) -> tuple[list[dict[str, Any]], float]:
        started = time.perf_counter()
        if self.model is None:
            loading_started = time.perf_counter()
            self.model = _embedder(self.config)
            self.embedding_load_ms = (time.perf_counter() - loading_started) * 1000
        vector = self.model.encode(format_query(self.config, query), normalize_embeddings=True).tolist()
        # Hard guard: only vectors from this exact embedding space can ever match.
        space = {"embedding_fingerprint": {"$eq": self.fingerprint}}
        matches = self.store.query(vector, limit, {"$and": [space, metadata_filter]} if metadata_filter else space)
        # The local corpus copy is authoritative (exact types); Pinecone metadata is the fallback.
        records = [{**self.by_id.get(payload.get("chunk_id"), {k: v for k, v in payload.items() if k != "embedding_fingerprint"}), "score": score, "rank_sources": {"dense": rank}}
                   for rank, (payload, score) in enumerate(matches, 1)]
        return records, (time.perf_counter() - started) * 1000

    def sparse(self, query: str, limit: int, metadata_filter: dict[str, Any] | None = None) -> tuple[list[dict[str, Any]], float]:
        started = time.perf_counter()
        scores = self.bm25.get_scores(tokenize(query))
        candidates = [index for index in range(len(scores)) if matches_filter(self.chunks[index], metadata_filter)]
        indexes = sorted(candidates, key=lambda index: (-scores[index], self.chunks[index]["chunk_id"]))[:limit]
        records = [{**self.chunks[index], "score": float(scores[index]), "rank_sources": {"bm25": rank}} for rank, index in enumerate(indexes, 1) if scores[index] > 0]
        return records, (time.perf_counter() - started) * 1000

    def fetch(self, chunk_ids: list[str]) -> dict[str, dict[str, Any]]:
        return self.store.fetch(chunk_ids)

    def retrieve(self, mode: str, query: str, top_k: int | None = None,
                 metadata_filter: dict[str, Any] | None = None) -> dict[str, Any]:
        """metadata_filter uses Pinecone filter syntax, e.g. {"language": {"$eq": "solidity"}}."""
        if mode == "hybrid_multi":
            return self.retrieve_multi(query, top_k, metadata_filter)
        if mode not in {"dense", "hybrid"}:
            raise ValueError(f"Unsupported retrieval mode: {mode}")
        top_k = top_k or self.config["top_k"]
        dense, dense_ms = self.dense(query, self.config["dense_candidates"] if mode != "dense" else top_k, metadata_filter)
        sparse, sparse_ms, fusion_ms, rerank_ms = [], 0.0, 0.0, 0.0
        ranked = dense
        if mode != "dense":
            sparse, sparse_ms = self.sparse(query, self.config["bm25_candidates"], metadata_filter)
            started = time.perf_counter(); ranked = rrf([dense, sparse], self.config["rrf_k"]); fusion_ms = (time.perf_counter() - started) * 1000
        return {"mode": mode, "query": query, "chunks": ranked[:top_k], "latency_ms": {"dense": dense_ms, "bm25": sparse_ms, "fusion": fusion_ms, "rerank": rerank_ms, "embedding_model_load": self.embedding_load_ms, "reranker_model_load": 0.0}}
