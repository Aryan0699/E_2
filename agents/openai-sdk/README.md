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
                in-memory-store.ts, local-sqlite-store.ts
  fake/         fake-mcp-server.ts                     TEMPORARY (get_balance + a blocked 'transfer')
  agent/        planner.ts, executor.ts, answerer.ts
  orchestrator.ts                                      only imports ports + agents
  config.ts                                            the only reader of process.env
  cli.ts, index.ts                                     index.ts is the composition root
scripts/        per-step test scripts
```

## Setup

```bash
cp .env.example .env     # set OPENAI_API_KEY
npm install
```

## Run / test

```bash
npm run typecheck
npm run test:offline     # no API key needed: MCP + allowlist, orchestrator, SQLite, restart
npm run test:step1       # one plain Agent call
npm run test:step2       # Executor alone calls get_balance; "send ETH" must fail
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

## Pointing at the real MCP server (Step 7)

Config only, e.g.:

```
MCP_COMMAND=node
MCP_ARGS=["--import","tsx","src/mcp/server.ts"]
MCP_CWD=../../core
MCP_ALLOWED_TOOLS=read_chain,get_abi,get_sol_code,fiat_fetch
```
