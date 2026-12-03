# Tools

Framework-free tool definitions. Each tool is a schema plus a handler and must
not import any MCP or agent-framework code; the MCP server is a thin adapter
that registers these tools.

## Available tools

- `extract/` — reads 1–5 http(s) URLs (plain HTTP first, a headless browser for HTML pages,
  same-host links up to `max_pages`) and returns the text of each page.

### extract: Input Firewall check

Extracted web content is external input, so the `extract` MCP tool sends it to the
Input Firewall for the prompt-injection check:

- After the pages are collected they are joined into ONE string, each page under a header line
  `=== Page1 ===`, `=== Page2 ===` (a digit glued to the word is not masked; "Page 1" or "of 3" would be), and passed once to
  `InputFirewall.run({ userId, sessionId, prompt, source: 'EXTERNAL' })`. `userId` and
  `sessionId` are the current call's signed-in user and chat session.
- The masked text is cut back into pages at those headers. If a header is missing, repeated or
  forged, `extract` withholds everything rather than fall back to the raw text.
- `BLOCK`: `extract` throws `CONTENT_BLOCKED` and returns no page text.
- `ALLOW` or `SUSPICIOUS`: the firewall's masked text (`sanitizedPrompt`) replaces the page
  `content`, so the LLM never sees the raw page text. A `SUSPICIOUS` verdict marks every page with
  `firewall: "SUSPICIOUS"`; the agent turns that into a warning trace and a `chat.warning`
  (`INPUT_SUSPICIOUS`) for the UI, like a suspicious chat message.
- If the firewall cannot be reached (worker down, invalid config, no caller identity) the
  failure is logged and `extract` still returns its pages.
- Logging: one JSON line on stderr per failure, in the same shape as `defineTool`'s error
  log: `level`, `tool: "extract"`, `event`, `promptId`, `causes` (full `causeChain`).
  Events: `firewall_scan_failed`, `firewall_scan_skipped_no_identity`, `firewall_scan_blocked`,
  `firewall_scan_result` (info: verdict, reason, injection score, flags, placeholder count, sizes, ms),
  `extract_output` (info: per page number, url, type, title, chars, truncated, firewall OK or
  SUSPICIOUS; set `EXTRACT_LOG_OUTPUT=1` to add the masked page text),
  `firewall_warmup_ready`, `firewall_warmup_failed`. Level: `error` for firewall
  `INVALID_INPUT` (our bad request) and non-firewall errors, `warn` for worker crash,
  timeout or startup failures and a missing caller identity. Each scan passes its
  `promptId` to `run()`, so the firewall's own log lines (verdict included) carry the same id.
  Raw page content is never logged.
- Wiring: `extractContent()` takes an optional `scan` hook (`extract/extract.ts`);
  `configureExtractRuntime()` (`src/mcp/mcp_tools/extract.ts`) builds it, and
  `configureHostRuntimes()` (`src/mcp/host_runtime.ts`) configures it with a firewall built
  on the first extract call. The MCP server also starts the firewall worker in the
  background at startup (`warmUpFirewall`), so the first extract does not wait for Python.
  Run `npm run firewall:run` once on a new machine to download the injection model ahead of time.
- Tests: `test/mcp/extract-firewall.test.ts`.

The existing `read_chain_tool/` remains at the repository root until its own layout
migration is handled separately.
