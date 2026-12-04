# core

TypeScript API and tool host. It owns authentication, encrypted application/vault storage, WebSocket chat,
the input-firewall worker, policy/phonebook APIs, MCP tools, private-fork simulation, transaction preparation,
execution tickets, and on-chain verification.

## Layout

```
src/
  config/env.ts            Validated application configuration (zod)
  logger/logger.ts         pino logger with redaction of prompt/value/key fields
  connectors/sqlcipher/    The only place a database connection is opened
  repositories/vault/      Vault schema (v5) and data access
  firewall/                Python worker supervisor, wire protocol, vault bridge, service
  chat/                    Firewall-first chat service, runtime contract and reference gate
  http/                    REST + authenticated WebSocket API host
  mcp/                     Tool registry, per-call host context and transaction runtime
  orchestrator/            Deterministic policy/simulation/preparation pipeline
  execution/               Browser-wallet handoff, state machine and receipt verification
  container.ts             Vault/firewall composition root
scripts/                   API clients and development/diagnostic entry points
test/                      node:test suites + Python stub worker fixture
```

## Flow

```
InputFirewall.run(input)
  -> PythonWorker (stdio NDJSON) -> input_guardrails.worker
       Stage 1 canonicalize -> Stage 2 secrets -> Stage 3 entity preparation -> Stage 4 prompt injection
                                                                         |
       vault.resolve  <---------------------------------------------------+
  <- VaultRepository.resolveMappings (one IMMEDIATE transaction, committed)
       -> placeholders returned after Stage 4 -> sanitized prompt built
  <- FirewallResult { verdict, sanitizedPrompt, placeholders, ... }
```

Python never opens the database. After Stage 4 classifies the input, the mapping
transaction commits before `sanitized_prompt` is built.
Protocol: [`contracts/firewall-protocol.schema.json`](../contracts/firewall-protocol.schema.json).

## Setup

```bash
cp .env.example .env          # adjust paths if needed
npm install
# Python side (from input_firewall/, see its README): venv, deps, spaCy model, Horizon model
```

Database keys use the OS keyring by default. `DB_KEY_BACKEND=file` selects restricted
key files in `DB_KEY_DIR` for containers and headless hosts. Keys are never stored
in `.env`.

## Usage

```ts
import { loadConfig } from './src/config/env.js';
import { createLogger } from './src/logger/logger.js';
import { createFirewallContainer } from './src/container.js';

const config = loadConfig();
const { firewall, vault, close } = createFirewallContainer(config, createLogger(config.log));
const result = await firewall.run({ userId: 'u1', sessionId: 's1', prompt: 'Send 5 ETH to alice.eth' });
// result.sanitizedPrompt -> "Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1>"
await close();
```

CLI:

```bash
npm run firewall:run -- --user u1 --session s1 --prompt "Send 5 ETH to alice.eth"
npm run db:query                                   # counts + all mappings
npm run db:query -- --user u1 --session s1
npm run db:query -- --sql "SELECT wallet_address, placeholder, value FROM placeholders"
```

`firewall:run` exits 0 on ALLOW/SUSPICIOUS, 1 on BLOCK, 3 on infrastructure failure.

## Checks

```bash
npm run typecheck
npm test
```

The application build excludes read-chain tests under `src/mcp/mcp_tools/read_chain_tool/src/tests/`.
The main `npm test` command runs `test/**/*.test.ts`; run the nested read-chain checks separately.
