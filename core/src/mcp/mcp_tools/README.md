# Tools

Framework-free tool definitions. Each tool is a schema plus a handler and must
not import any MCP or agent-framework code; the MCP server is a thin adapter
that registers these tools.

## Available tools

- `resolve_tool/` — TypeScript session-scoped placeholder resolver. It contains its own
  package metadata, documentation, and tests and has no Input Guardrails dependency.
- `extract/` — reads 1–5 http(s) URLs (plain HTTP first, a headless browser for HTML pages,
  same-host links up to `max_pages`) and returns the text of each page.

### extract: Input Firewall check

Extracted web content is external input, so the `extract` MCP tool sends it to the
Input Firewall for the prompt-injection check:

- After all pages are collected, their `content` is joined into one string and passed to
  `InputFirewall.run({ userId, sessionId, prompt, source: 'EXTERNAL' })`. `userId` and
  `sessionId` are the current call's signed-in user and chat session.
- Only the firewall's public `run()` is used; no firewall code is changed. The firewall's
  verdict is not acted on here: the pages are returned as extracted.
- If the firewall cannot be reached (worker down, invalid config, no caller identity) the
  failure is logged and `extract` still returns its pages.
- Logging: one JSON line on stderr per failure, in the same shape as `defineTool`'s error
  log: `level`, `tool: "extract"`, `event`, `promptId`, `causes` (full `causeChain`).
  Events: `firewall_scan_failed`, `firewall_scan_skipped_no_identity`,
  `firewall_warmup_ready`, `firewall_warmup_failed`. Level: `error` for firewall
  `INVALID_INPUT` (our bad request) and non-firewall errors, `warn` for worker crash,
  timeout or startup failures and a missing caller identity. Each scan passes its
  `promptId` to `run()`, so the firewall's own log lines (verdict included) carry the same id.
  Page content is never logged; a successful scan writes no line of its own.
- Wiring: `extractContent()` takes an optional `scan` hook (`extract/extract.ts`);
  `configureExtractRuntime()` (`src/mcp/mcp_tools/extract.ts`) builds it, and
  `configureHostRuntimes()` (`src/mcp/host_runtime.ts`) configures it with a firewall built
  on the first extract call. The MCP server also starts the firewall worker in the
  background at startup (`warmUpFirewall`), so the first extract does not wait for Python.
  Run `npm run firewall:run` once on a new machine to download the injection model ahead of time.
- Tests: `test/mcp/extract-firewall.test.ts`.

The existing `read_chain_tool/` remains at the repository root until its own layout
migration is handled separately.
