# Ethereum AI wallet agent

An encrypted, local-first wallet assistant with a React/Wagmi client, a TypeScript API host, an input-firewall worker,
an OpenAI Agents SDK runtime, MCP tools, private-fork transaction simulation, and browser-wallet execution.

## Current status

The main chat path is implemented: account/password + SIWE sign-in, authenticated WebSocket chat, firewall-before-model,
request-scoped tools, proposal/simulation, and wallet execution with on-chain verification. The branch is not yet a
production release. Review the current security, migration, policy, idempotency, and test blockers in the architecture
audit before deployment.

## Packages

- `core/`: API/WebSocket host, authentication, encrypted databases, firewall bridge, policy, MCP tools, simulation,
  transaction preparation, and execution verification.
- `agents/openai-sdk/`: planner/executor/answerer runtime loaded by the core chat host.
- `frontend/`: React + Vite + Wagmi chat, policy, phonebook, activity, and transaction review UI.
- `ui/`: Design system, Stitch CLI workspace, ChatGPT/Claude mobile design specs, and reference assets.
- `input_firewall/`: Python prompt-injection/entity pipeline, launched and owned by core.
- `contracts/`: cross-boundary JSON schemas.

## Documentation

- [Current architecture audit](docs/repository-architecture-audit.md): release readiness, high/medium/low changes,
  schema decisions, redundancy, and verification evidence.
- [Database tables and columns](docs/database-tables-and-columns.md): final migrations 1–25 and vault/adapter schemas.
- [Orchestrator](docs/orchestrator.md): deterministic checks, policy, simulation, tracing, and preparation records.
- [Execution](docs/execution.md): proposal review, browser-wallet submission, and on-chain verification.
- [Transaction simulator](docs/simulator.md): one private Anvil fork per request.
- [Frontend](frontend/README.md): connected pages, sign-in, configuration, and verification commands.
- [UI & Stitch Design System](ui/README.md): ChatGPT/Claude-inspired design system, Stitch tokens, and onboarding spec.
- [OpenAI SDK agent](agents/openai-sdk/README.md): model loop, MCP filter, clarification, and storage adapters.
- [Minimal wallet agent](agents/openai-sdk/src/minimal/README.md): alternative single-agent runtime using the existing tools;
  start it with `npm run http:minimal` in `core`.

## Development entry points

Each package currently owns its install and scripts; there is not yet a root workspace command.

```bash
# API host (requires core/.env and the agent/firewall dependencies)
cd core
npm install
npm run http

# UI
cd ../frontend
npm install
npm run dev
```

See each package's `.env.example`. Do not copy development secrets or local database keys into frontend `VITE_*`
variables; Vite variables are public browser configuration.
