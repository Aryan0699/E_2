### Agents

### Docs

- [Orchestrator](docs/orchestrator.md): one request from proposal to signed transactions: checks, simulation,
  approval, wallet, tracing and run storage.
- [Execution](docs/execution.md): handing a checked request to the user's own wallet: tickets, approval,
  sending and on-chain verification.
- [Frontend](frontend/README.md): the user's app; wallet sign-in and the review-and-send screen (Vite + React + Wagmi).
- [Transaction simulator](docs/simulator.md): factual simulation on local Anvil forks, one private fork per request.
