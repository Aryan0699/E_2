# Ethereum AI Wallet Agent — frontend

A React + TypeScript + Vite frontend for the wallet agent. The interface preserves the reference’s grey-white and pale blue gradients. Tailwind v4 is configured alongside shared CSS tokens and reusable components.

## Run

Requires Node.js 22+ and npm.

```bash
npm install
npm run dev
```

Open http://localhost:5173. Verification commands:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## Wallet and execution (connected)

Opening `/?ticket=<id>` shows the review-and-send screen, connected to the real backend (core: `npm run http`):

1. **Connect** a browser wallet (wagmi, injected: MetaMask, Rabby, …).
2. **Sign in** with it (Sign-In with Ethereum): the wallet signs a short message; the API host returns a session
   token. Nothing is sent and no gas is spent. The token authorizes the REST calls and the WebSocket.
3. **Review** what the simulation found, **approve**, then confirm each step in the wallet. Progress is pushed live
   over the API host's WebSocket (`ticket.subscribe`); approving, reporting a step and rejecting are HTTP POSTs.

Code: `src/features/auth` (sign-in), `src/features/realtime` (the shared WebSocket: auth, resubscribe after a
reconnect, back-off), `src/features/execution` (API client, runner, screen), `src/features/wallet` (wagmi).
Settings: `VITE_API_URL` (default `/api`, proxied in dev to `API_PROXY_TARGET`, REST and WebSocket),
`VITE_CHAIN_IDS` + `VITE_RPC_URL_<id>`. The API host must allow this origin (`HTTP_ALLOWED_ORIGINS`) and sign-in
domain (`AUTH_SIWE_DOMAIN=localhost:5173`) and list the chain in `AUTH_CHAIN_IDS`.

A ticket belongs to the wallet it was made for: sign in with that wallet to see it.

## Pages and the routes they use

There is no mock mode: every page talks to the API host (core: `npm run http`). Sign-in happens on the Chat page
(connect the wallet, then sign in); the other pages ask you to do that first instead of calling the API without a
session.

| Page | Backend |
|---|---|
| Chat | WebSocket `chat.*` messages at `<VITE_API_URL>/ws` (sign-in, then chat with the agent) |
| Activity | `GET /chat/transactions`: your execution tickets and their transactions; a row opens `/?ticket=<id>` |
| Permissions | `GET /policy` and `GET /policy/across-wallets`: the limits every proposal is checked against (read only for now) |
| Phonebook | `/phonebook` (contacts) and `/phonebook/blocked` (blocked addresses) |
| Review screen (`/?ticket=<id>`) | `/execution/*` REST + `ticket.subscribe` on the WebSocket |

Copy `.env.example` to `.env` and restart Vite after changing environment variables. The settings are
`VITE_API_URL` (default `/api`, proxied in dev to `API_PROXY_TARGET`), `VITE_WS_URL` (optional) and the chains
(`VITE_CHAIN_IDS`, `VITE_RPC_URL_<id>`). Vite variables are public; do not put secrets in them.

`src/services/apiClient.ts` sends REST calls with the session token (`Authorization: Bearer …`), JSON bodies,
optional AbortController signals and an `Idempotency-Key` on mutations. Components call services, never `fetch`
directly. Responses are rendered as text, never as HTML.

Not built yet (no backend routes): wallet balances, privacy controls, app settings and the security test lab. Those
pages were demo-only and have been removed.

## Structure

`src/app` holds shared app state and the shell; `components` holds layout, chat and common controls; `pages` the
four pages; `features` the wallet sign-in (`auth`), live chat (`chat`), the review-and-send flow (`execution`), the
shared WebSocket (`realtime`) and wagmi (`wallet`); `services` the REST clients; `hooks` loading helpers; `styles`
the palette and responsive layout.
