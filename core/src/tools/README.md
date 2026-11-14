# Tools

Framework-free tool definitions. Each tool is a schema plus a handler and must
not import any MCP or agent-framework code; the MCP server is a thin adapter
that registers these tools.

## Available tools

- `resolve_tool/` — TypeScript session-scoped placeholder resolver. It contains its own
  package metadata, documentation, and tests and has no Input Guardrails dependency.

The existing `read_chain_tool/` remains at the repository root until its own layout
migration is handled separately.
