# web

The user's app for executing a request the assistant proposed: review what the simulation found, approve, and send
each step from the user's own wallet. Vite + React + Wagmi; no server of its own.

The backend never signs. This app passes each transaction request to the wallet **unchanged**, reports the hash, and
the backend verifies on chain what was actually sent ([docs/execution.md](../docs/execution.md)).

## Layout

```
src/
  execution/            framework-free client logic (portable to any React app, e.g. Next.js)
    types.ts            the execution API's JSON (ticket, steps, SSE updates)
    api.ts              HTTP client: getTicket, approve, submitStep, reject
    events.ts           SSE over fetch: parser, reconnect, stops at a final state
    transaction.ts      request → wallet parameters (unchanged); plain-language description
    runner.ts           approve → per step: switch chain → wallet sends → report → wait for the chain
    labels.ts           text for status, reason and notice codes
    useTicket.ts        React: follow a ticket live
    ExecutionPanel.tsx  React: the review and send screen
  wagmi.ts              chains and connectors, from configuration
  config.ts             VITE_* settings
test/                   node:test (unit), test/integration (real backend + Anvil)
```

## Flow

```
open ?ticket=<id>  → SSE: current state (requests, simulation, status)
Approve and send   → POST approve(intentHash)
  for each step    → switch chain → wallet pop-up → hash kept locally → POST step (202)
                   → SSE: confirmed → next step
Decline            → POST reject          (also when the user declines in the wallet)
```

**Removed steps are shown.** If the proposal had steps that would fail on chain, the backend removed them and
checked the rest again; the screen lists them under "Removed before approval" with the reason, and numbers the
remaining steps as the proposal did. Approving sends only the remaining steps.

**Never sends twice.** A sent hash is kept in `localStorage` until the backend has it. After a reload, the runner
reports the kept hash, or waits for a step the backend already has, instead of asking the wallet again.
**Wrong account** (connected ≠ the ticket's account) sends nothing.

## Run

```bash
cp .env.example .env
npm install
npm run dev            # http://localhost:5173, /api/execution proxied to the backend
```

Backend (in `core/`): `npm run execution:serve`, with `RPC_URL_<chainId>` set for the ticket's chain. A ticket to
open comes from the assistant (`propose_transaction`), or for development from
`npm run orchestrate -- --prepare --save <intent.json>` (user `dev-user`).

| Variable | Meaning |
|---|---|
| `VITE_EXECUTION_API_URL` | a path (proxied in dev to `EXECUTION_PROXY_TARGET`) or a full URL (then add this app's origin to the backend's `EXECUTION_ALLOWED_ORIGINS`) |
| `VITE_CHAIN_IDS`, `VITE_RPC_URL_<id>` | chains the wallet may be asked to use; `VITE_CHAIN_NAME_<id>`, `VITE_CHAIN_SYMBOL_<id>` optional |
| `VITE_DEV_USER` | **development only**: sent as `x-dev-user` to `execution:serve`. With a real backend the session cookie identifies the user |

## Checks

```bash
npm run typecheck
npm test               # unit
npm run test:e2e       # this app's client code against the real backend on a throwaway Anvil (needs anvil)
npm run build
```

## Not done yet

- Real sign-in: the backend's `authenticate` decides; this app sends cookies (`credentials: 'include'`).
- Wallets other than browser-injected ones (WalletConnect, Coinbase) are one connector each in `wagmi.ts`.
- Smart accounts (`simple`, `kernel`) need batched sending (`useSendCalls`) and their own backend verifier.
