"""Tree-sitter based, syntax-preserving Solidity chunking.

Each retrieval unit is one complete AST declaration.  In particular, a
function, modifier, state variable, event, error, struct, enum, or contract
level declaration is never cut in the middle merely to meet a token budget.
"""
from __future__ import annotations

from typing import Any

from .util import stable_hash

_TOP_LEVEL = {"pragma_directive", "import_directive", "using_directive"}
_CONTRACTS = {"contract_declaration", "interface_declaration", "library_declaration"}
_MEMBERS = {
    "function_definition", "modifier_definition", "constructor_definition",
    "fallback_receive_definition", "state_variable_declaration", "event_definition",
    "error_declaration", "struct_declaration", "enum_declaration", "using_directive",
    "type_definition",
}


def _parser():
    """Create the parser using the Tree-sitter 0.25 grammar ABI."""
    try:
        from tree_sitter import Language, Parser
        import tree_sitter_solidity
    except ImportError as exc:  # Explicit: never degrade Solidity to windows.
        raise RuntimeError(
            "AST chunking requires tree-sitter and tree-sitter-solidity. "
            "Run `uv sync` from the rag directory before ingesting Solidity."
        ) from exc
    language = Language(tree_sitter_solidity.language())
    return Parser(language)


def _text(source: bytes, node: Any) -> str:
    return source[node.start_byte:node.end_byte].decode("utf-8", errors="replace").strip()


def _first_identifier(source: bytes, node: Any) -> str | None:
    for child in node.children:
        if child.type == "identifier":
            return _text(source, child)
    return None


def _location(node: Any) -> str:
    return f"lines:{node.start_point[0] + 1}-{node.end_point[0] + 1};bytes:{node.start_byte}-{node.end_byte}"


def chunk_solidity(document: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    """Return declaration chunks and parser warnings for one `.sol` document."""
    source = document["content"].encode("utf-8")
    tree = _parser().parse(source)
    warnings: list[str] = []
    if tree.root_node.has_error:
        warnings.append("Tree-sitter reported syntax errors; chunks retain only recovered complete nodes.")

    preamble = [_text(source, node) for node in tree.root_node.named_children if node.type in _TOP_LEVEL]
    chunks: list[dict[str, Any]] = []

    def emit(node: Any, *, contract_name: str | None, inheritance: list[str], kind: str, symbol: str | None) -> None:
        declaration = _text(source, node)
        if not declaration:
            return
        context = []
        if preamble:
            context.append("// File preamble (pragma/import context)\n" + "\n".join(preamble))
        if contract_name:
            inherited = ", ".join(inheritance) if inheritance else "none"
            context.append(f"// AST context: {kind} {contract_name}; inherits: {inherited}")
        content = "\n\n".join(context + [declaration])
        location = _location(node)
        chunk_id = stable_hash({"document": document["document_id"], "location": location, "content": content})
        chunks.append({
            "chunk_id": chunk_id, "document_id": document["document_id"], "title": document["title"],
            "heading_path": [item for item in (contract_name, symbol) if item], "content": content,
            "source_type": document["source_type"], "version": document["version"],
            "trust_level": document["trust_level"], "language": "solidity",
            "compiler_version": document["version"], "source_url": document["source_url"],
            "source_location": location, "content_hash": stable_hash(content), "parent_chunk_id": None,
            "related_chunk_ids": [], "chunking_method": "tree_sitter_solidity_ast_declaration_v1",
            "ast_node_type": node.type, "contract_name": contract_name, "inheritance": inheritance,
            "symbol_name": symbol, "oversized_ast_unit": len(content.split()) > 512,
        })

    for node in tree.root_node.named_children:
        if node.type in _TOP_LEVEL:
            continue
        if node.type not in _CONTRACTS:
            emit(node, contract_name=None, inheritance=[], kind="file", symbol=_first_identifier(source, node))
            continue
        contract_name = _first_identifier(source, node) or "anonymous"
        body = next((child for child in node.named_children if child.type == "contract_body"), None)
        header = source[node.start_byte:body.start_byte].decode("utf-8", errors="replace") if body else _text(source, node)
        inheritance = []
        if " is " in header:
            inheritance = [part.strip().split("(", 1)[0].strip() for part in header.split(" is ", 1)[1].split(",") if part.strip()]
        if body is None:
            emit(node, contract_name=contract_name, inheritance=inheritance, kind=node.type, symbol=contract_name)
            continue
        members = [child for child in body.named_children if child.type in _MEMBERS]
        if not members:
            emit(node, contract_name=contract_name, inheritance=inheritance, kind=node.type, symbol=contract_name)
        for member in members:
            emit(member, contract_name=contract_name, inheritance=inheritance, kind=node.type, symbol=_first_identifier(source, member))
    if not chunks:
        raise RuntimeError(f"Tree-sitter produced no chunkable declaration for {document['path']}")
    return chunks, warnings


_DECLARATIONS = {"function_definition", "modifier_definition", "state_variable_declaration", "constructor_definition",
                 "fallback_receive_definition"}


def declared_members(source: str) -> set[str]:
    """Names of everything a contract in `source` declares: functions (any visibility), modifiers, state variables,
    `constructor`, `receive` and `fallback`. Comments and strings are never declarations, so they never count.
    Used by the requirement-mapping gate: a requirement may be implemented by any of these, not only by ABI entries."""
    data = source.encode("utf-8")
    names: set[str] = set()

    def visit(node: Any) -> None:
        if node.type in _DECLARATIONS:
            if node.type == "constructor_definition":
                names.add("constructor")
            elif node.type == "fallback_receive_definition":
                names.add(_text(data, node.children[0]))  # the keyword: receive / fallback
            else:
                name = _first_identifier(data, node)
                if name:
                    names.add(name)
        for child in node.children:
            visit(child)

    visit(_parser().parse(data).root_node)
    return names
