import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from bs4 import BeautifulSoup
from pypdf import PdfReader

from .solidity_ast import chunk_solidity
from .util import ROOT, load_yaml, stable_hash, write_json


def _read(path: Path) -> tuple[str, list[str]]:
    suffix = path.suffix.lower()
    if suffix in {".md", ".txt", ".sol"}:
        return path.read_text(encoding="utf-8", errors="replace"), []
    if suffix in {".html", ".htm"}:
        soup = BeautifulSoup(path.read_text(encoding="utf-8", errors="replace"), "html.parser")
        for tag in soup(["nav", "footer", "script", "style", "aside"]):
            tag.decompose()
        blocks: list[str] = []
        for tag in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "pre", "table"]):
            text = tag.get_text(" ", strip=True)
            if not text:
                continue
            if tag.name.startswith("h") and tag.name[1:].isdigit():
                blocks.append("#" * int(tag.name[1:]) + " " + text)
            elif tag.name == "pre":
                blocks.append("```\n" + text + "\n```")
            else:
                blocks.append(text)
        return "\n\n".join(blocks), []
    if suffix == ".pdf":
        warnings: list[str] = []
        reader = PdfReader(str(path))
        pages = []
        for index, page in enumerate(reader.pages, 1):
            text = page.extract_text() or ""
            if not text.strip():
                warnings.append(f"page {index}: no extractable text")
            pages.append(f"[page {index}]\n{text}")
        return "\n\n".join(pages), warnings
    raise ValueError(f"Unsupported source type: {path}")


def _heading_path(text: str) -> list[str]:
    headings = re.findall(r"^#{1,6}\s+(.+)$", text, flags=re.MULTILINE)
    return headings[-3:] or []


def _chunks(document: dict[str, Any], size: int, overlap: int) -> list[dict[str, Any]]:
    """Chunk text while retaining the active HTML/Markdown heading path."""
    sections: list[tuple[list[str], list[str]]] = []
    active_headings: list[str] = []
    current: list[str] = []
    for line in document["content"].splitlines():
        match = re.match(r"^(#{1,6})\s+(.+?)\s*$", line)
        if match:
            if current:
                sections.append((active_headings.copy(), current)); current = []
            level, heading = len(match.group(1)), match.group(2)
            active_headings = active_headings[: level - 1] + [heading]
        elif line.strip():
            current.append(line.strip())
    if current:
        sections.append((active_headings.copy(), current))
    if not sections:
        sections = [([], [document["content"]])]
    output: list[dict[str, Any]] = []
    for heading_path, lines in sections:
        words = " ".join(lines).split()
        if not words:
            continue
        step = max(1, size - overlap)
        for start in range(0, len(words), step):
            section = " ".join(words[start : start + size])
            if not section:
                continue
            location = f"tokens:{start}-{min(start + size, len(words))}"
            chunk_id = stable_hash({"document": document["document_id"], "location": location, "content": section})
            output.append({
                "chunk_id": chunk_id,
                "document_id": document["document_id"],
                "title": document["title"],
                "heading_path": heading_path,
                "content": section,
                "source_type": document["source_type"],
                "version": document["version"],
                "trust_level": document["trust_level"],
                "language": "solidity" if document["path"].endswith(".sol") else "text",
                "compiler_version": document["version"] if document["path"].endswith(".sol") else None,
                "source_url": document["source_url"],
                "source_location": location,
                "content_hash": stable_hash(section),
                "parent_chunk_id": None,
                "related_chunk_ids": [],
                "chunking_method": "section_window_512_whitespace_v1",
                "ast_node_type": None,
                "contract_name": None,
                "inheritance": [],
                "symbol_name": None,
            })
            if start + size >= len(words):
                break
    return output


def ingest(config_path: str | Path) -> dict[str, int]:
    config = load_yaml(config_path)
    docs, chunks, warnings = [], [], []
    pilot_manifest = ROOT / "data" / "manifests" / "pilot_sources.json"
    fetched_urls: dict[str, str] = {}
    if pilot_manifest.exists():
        manifest_data = json.loads(pilot_manifest.read_text(encoding="utf-8"))
        # Accept the current list format and earlier map-based manifests. A
        # malformed entry is ignored: its document retains the source-level
        # URL and is reported through the normal provenance fields.
        if isinstance(manifest_data, dict) and isinstance(manifest_data.get("records"), list):
            entries = manifest_data["records"]
        elif isinstance(manifest_data, dict) and isinstance(manifest_data.get("sources"), list):
            entries = manifest_data["sources"]
        elif isinstance(manifest_data, dict):
            entries = manifest_data.values()
        else:
            entries = manifest_data
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            path_value, url_value = entry.get("path"), entry.get("url")
            if isinstance(path_value, str) and isinstance(url_value, str):
                fetched_urls[path_value.replace("\\", "/")] = url_value
    for source in config.get("sources", []):
        root = ROOT / source["path"]
        if not root.exists():
            warnings.append(f"{source['source_id']}: source directory missing: {root}")
            continue
        for path in sorted(item for item in root.rglob("*") if item.is_file()):
            try:
                content, file_warnings = _read(path)
            except Exception as exc:
                warnings.append(f"{path}: {exc}")
                continue
            if not content.strip():
                warnings.append(f"{path}: empty content")
                continue
            relative = path.relative_to(root).as_posix()
            fetched_path = f"data/raw/{source['source_id']}/{relative}"
            document = {
                "document_id": stable_hash({"source": source["source_id"], "path": relative, "content": content}),
                "title": path.stem.replace("_", " "),
                # Prefer the immutable, per-file URL captured at download time.
                # A collection home page is not sufficient evidence provenance.
                "source_url": fetched_urls.get(fetched_path, source["source_url"]),
                "source_type": source["source_type"], "trust_level": source["trust_level"],
                "version": str(source["version"]), "license": source["license"],
                "retrieved_at": datetime.now(timezone.utc).isoformat(), "content_hash": stable_hash(content),
                "sections": _heading_path(content), "content": content, "path": relative,
            }
            docs.append(document)
            if path.suffix.lower() == ".sol":
                ast_chunks, ast_warnings = chunk_solidity(document)
                chunks.extend(ast_chunks)
                warnings.extend(f"{path}: {warning}" for warning in ast_warnings)
            else:
                chunks.extend(_chunks(document, 512, 64))
            warnings.extend(f"{path}: {warning}" for warning in file_warnings)
    processed = ROOT / "data" / "processed"
    processed.mkdir(parents=True, exist_ok=True)
    for name, records in (("documents.jsonl", docs), ("chunks.jsonl", chunks)):
        with open(processed / name, "w", encoding="utf-8") as handle:
            for record in records:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    corpus_hash = stable_hash([chunk["content_hash"] for chunk in chunks])
    methods = sorted({chunk.get("chunking_method", "unknown") for chunk in chunks})
    write_json(
        ROOT / "data" / "manifests" / "corpus_manifest.json",
        {
            "corpus_hash": corpus_hash,
            "documents": len(docs),
            "chunks": len(chunks),
            "chunking_methods": methods,
            "warnings": warnings,
        },
    )
    return {"documents": len(docs), "chunks": len(chunks), "warnings": len(warnings)}
