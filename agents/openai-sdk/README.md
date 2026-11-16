# OpenAI Agents SDK runtime

Planner-executor runtime. Consumes tools from the core MCP server.

```
Terminal → Orchestrator
             ├─ load last N messages from StateStore
             ├─ Planner (no tools)  → { goal, direct_answer, steps[] }
             ├─ Executor (MCP tools, allowlisted) → one step at a time → { status, output, error }
             ├─ save plan, each step as it finishes, final answer
             └─ Answerer (no tools) → final answer
```

## Layout

```
src/
  ports/        state-store.ts, tool-provider.ts       interfaces only
  adapters/     stdio-tool-provider.ts                 MCPServerStdio + static allowlist filter
                core-db-store.ts                       encrypted core/data/app.db (default)
                in-memory-store.ts, local-sqlite-store.ts   tests / local fallback
  agent/        planner.ts, executor.ts, answerer.ts
  orchestrator.ts                                      only imports ports + agents
  config.ts                                            the only reader of process.env
  cli.ts, index.ts                                     index.ts is the composition root
scripts/        per-step test scripts
```

## Setup

```bash
cp .env.example .env     # set OPENAI_API_KEY (+ OPENAI_BASE_URL for Groq)
npm install

# The MCP server is core/src/mcp/server.ts, spawned over stdio. It needs:
cd ../../core && npm ci && cp .env.example .env
# then in core/.env set RPC_URL_1 (read_chain), ETHERSCAN_API_KEY + ABI_FETCH
# (get_sol_code, get_abi) and FIAT_FETCH (fiat_fetch).
```

## Run / test

```bash
npm run typecheck
npm run test:offline     # no LLM key needed: real MCP + allowlist, orchestrator, SQLite, restart
npm run test:step1       # one plain Agent call
npm run test:step2       # Executor alone reads a balance via read_chain; "send ETH" must fail
npm run test:step3       # Planner on 6 prompt shapes
npm run test:step4       # full flow, in-memory store
npm run test:step5       # SQLite + "what about the other wallet?" follow-up
npm start -- --session my-session    # CLI; restart with the same id to continue
```

## Tool permissions

`MCP_ALLOWED_TOOLS` (comma-separated) is turned into an SDK static tool filter at
startup, so tools outside it are never shown to the model. An empty list refuses to
start (the SDK would otherwise allow everything). To widen permissions, add names and
restart — no code changes.

## MCP server

`MCP_COMMAND`, `MCP_ARGS`, `MCP_CWD` (relative to this folder) select the server; the
defaults run `core/src/mcp/server.ts` with `core/.env`. The child process does not
inherit this app's environment, so the LLM key never reaches the MCP server.

Allowlisted (read-only): `read_chain`, `get_abi`, `get_sol_code`, `fiat_fetch`.
Deliberately excluded: `build_txn`, `build_smart_txn` (build transactions), `resolve`,
`reference_calculator` (write to the DB), `extract` (untrusted web text into the model).

## Storage (`STORE`)

- `core-db` (default): core's encrypted `core/data/app.db` via the `core/src/db` helpers
  (`query`/`queryOne`/`execute`/`transaction`, never `getDb()`). Tables `agent_sessions`,
  `agent_messages`, `agent_runs`, `agent_steps` come from core migration 3
  (`create_agent_tables`). Key from the OS keyring; DB path/keyring read from `core/.env`,
  so it is the same DB the MCP server uses.
- `sqlite`: plain local file `data/agent.db` (unencrypted; for quick tests only).
- `memory`: lost on exit.

Inspect what's stored (from `core/`):

```bash
node --env-file=.env --import tsx -e "
import('./src/db/index.ts').then(({ query }) =>
  console.table(query('SELECT role, content FROM agent_messages ORDER BY id DESC LIMIT 10')))"
```
