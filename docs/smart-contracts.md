# Smart contracts: how to run and test

All contract logic lives in `core/src/contracts/`. **`catalog.ts` is the single source of truth** for what the
OpenZeppelin path supports. Add a feature there and the tool descriptions, zod spec, Wizard mapping, router,
intent checks and simulator probes all pick it up.

## Pipeline
```
prompt → input firewall (names/numbers → placeholders; name/symbol keep the user's original words)
→ planner → executor → contract tool (experiment A or B)
   spec → zod mapping (catalog) → intent checks → route
     OpenZeppelin: Wizard → solc 0.8.39 (OZ 5.7.0 only) → CREATE2 deploy plan → artifact
     RAG:          extraction (fresh LLM session) → fsm-scg/rag/service.py → recompiled in core → artifact
→ propose_transaction({kind:"contract_deploy", artifactId}) → policy → simulation on a fork
   (+ intent probes: does the deployed contract match the request?) → ticket → user signs in their wallet
```
| File | Responsibility |
|---|---|
| `catalog.ts` | features/params, their Wizard options, look-alikes ("NOT this"), literal fields |
| `spec.ts` | zod spec → Wizard options; anything unmappable becomes a leftover |
| `intent.ts` | A: every number used; B: a blind fresh-session requirement list; D: quotes are the user's words and mean exactly the feature |
| `route.ts` | the routing decision for both experiments (pure function) |
| `build.ts` | Wizard source, compile, CREATE2 plans: plain, UUPS, transparent, Governor package |
| `probes.ts` | read-only checks on the simulator fork after the deploy |
| `rag.ts`, `pipeline.ts`, `store.ts` | RAG client + extraction, the orchestrating service, persistence |

## Routing
Two tools, `build_standard_contract` + `build_custom_contract`; the LLM picks one. On the standard tool, zod still
maps the spec onto the OpenZeppelin catalog, and any field it cannot express overrides the choice to the custom (RAG)
path, logged as an LLM misjudgement.

Every decision is logged in `contract_routing_log`.

## Setup
1. `core/.env`: copy the "Smart contracts" block from `.env.example`. `CONTRACT_LLM_*` must hold a **valid** key for
   the same model as the agent.
2. Policy: add `contract_deploy` and `contract_setup` to `supportedOperations` (see `config/user-configurables.example.json`).
3. Agent: add the contract tools and `propose_transaction` to `MCP_ALLOWED_TOOLS`, e.g.
   `MCP_ALLOWED_TOOLS=read_chain,get_abi,get_sol_code,fiat_fetch,build_standard_contract,build_custom_contract,propose_transaction,execution_status`
4. Custom contracts: start the service with `cd fsm-scg/rag && set RAG_SERVICE_TOKEN=<32+ chars> && .venv\Scripts\python service.py`,
   and put the same token in `core/.env` as `RAG_SERVICE_TOKEN`.

## Tests
| Command (in `core/`) | What it proves |
|---|---|
| `node --import tsx --test "test/unit/contracts/*.test.ts"` | catalog→Wizard for every feature, UUPS/transparent/Governor plans, CREATE2 addresses, mapping, intent checks, look-alikes, routing for both modes, literal names, placeholder filling |
| `npm run test:contracts-e2e` (needs `SIMULATOR_ANVIL_BIN`) | real simulator on a local chain: each standard deploys and every intent check passes; a mismatched, unknown or duplicate contract **fails** |
| `npm run eval:contracts -- both` | **live LLM**: experiment A vs B on 38 labelled prompts. Reports route accuracy per category, field mapping (type/features/params/upgradeable/name/symbol), look-alike traps, clarification (asked when needed / asked needlessly), fix rounds, LLM tool choice and zod overrides |
| `npm run eval:rag [-- --generate]` | **live LLM**: requirement recall/precision, "only X can" understanding, clarification. With `--generate`: compile, safety, Slither, blind tests written by a fresh LLM session (request + ABI only), mutation, and "helpful" (requirements proven by tests) |
| `cd fsm-scg/rag && .venv\Scripts\python -m pytest tests` | service gate, static rules, mapping gate, generated tests on a real escrow (incl. catching a missing access check), mutation |

## Not supported / known limits
- Allowlist, blocklist and freeze need OpenZeppelin's **unaudited** community contracts (not on npm), so they are
  routed to the custom path. Stablecoin/RWA therefore aren't separate standard types.
- Multi-step deploys (UUPS, Governor) are one ticket with several transactions. They aren't atomic for an EOA. If the
  user stops halfway, the leftover state is harmless (an unused implementation, or a timelock that still has the
  user as admin).
- Custom contracts are AI-generated and unaudited: testnet-only unless `CONTRACT_RAG_MAINNET=on`.
