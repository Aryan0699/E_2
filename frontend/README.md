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

## API modes

Copy `.env.example` to `.env` and restart Vite after changing environment variables.

| Variable            | Default | Purpose                                                                      |
| ------------------- | ------- | ---------------------------------------------------------------------------- |
| `VITE_API_MODE`     | `mock`  | Set to `http` to call your backend.                                          |
| `VITE_API_BASE_URL` | empty   | Backend origin, e.g. `http://localhost:8000`. Empty uses same-origin routes. |

Mock mode simulates asynchronous requests, confirmed responses, cancellation, idempotent retries, and failures in `src/mocks/adapter.ts`. State is held in memory and resets on page reload. Multiple conversations persist while navigating between pages. Settings has a “simulate next request failure” action for checking error states. Mock replies are deterministic fixtures, not AI inference.

HTTP mode uses native `fetch`, cookie/session authentication (`credentials: include`), JSON bodies, optional AbortController signals, and `Idempotency-Key` headers for mutations. The backend must establish authentication, authorize every operation, validate input, enforce spending rules, provide appropriate CSRF protection, and configure CORS for the frontend origin. Never use a frontend-supplied user ID as authentication. Vite variables are public; do not add secrets to them.

All routes live in `src/services/`. The unimplemented `WalletConnector` and `TransactionBackend` interfaces document the future EOA, simulation, broadcasting, and confirmation boundaries. Components call services rather than using fetch. DTOs are defined in `src/types/index.ts`. Responses are rendered as text, never executable HTML.

## Proposed integration contracts

These contracts are frontend stubs. There is no backend in this project. Successful JSON responses directly contain the DTO below, rather than an envelope. Non-2xx responses may include `{ "message": "…" }`.

| Method | Route                       | Request → response                                                                                             |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/conversations`        | `Conversation[]`                                                                                               |
| POST   | `/api/conversations`        | new `Conversation`                                                                                             |
| POST   | `/api/chat`                 | `{conversationId, message}` → `{messages: Message[]}` (new user + assistant messages)                          |
| GET    | `/api/wallet`               | `Wallet` with account, network, chain ID, balances                                                             |
| POST   | `/api/wallet/connect`       | `Wallet`                                                                                                       |
| POST   | `/api/wallet/disconnect`    | `Wallet`                                                                                                       |
| PATCH  | `/api/wallet/network`       | `{network}` → `Wallet`                                                                                         |
| POST   | `/api/proposals/:id/review` | `{reviewed: boolean}`                                                                                          |
| POST   | `/api/proposals/:id/sign`   | `{success, text, hash?}`; real integration must delegate approval/signing to the user's EOA connector          |
| POST   | `/api/proposals/:id/cancel` | `{cancelled: boolean}`                                                                                         |
| GET    | `/api/activity`             | `Activity[]` (transaction + agent categories)                                                                  |
| GET    | `/api/permissions`          | `Permission[]`                                                                                                 |
| PATCH  | `/api/permissions/:id`      | `{value: 'deny' \| 'ask' \| 'task' \| 'session' \| 'persistent'}` → confirmed `Permission`                     |
| GET    | `/api/restrictions`         | `Restrictions`                                                                                                 |
| PATCH  | `/api/restrictions`         | full `Restrictions` → confirmed `Restrictions`                                                                 |
| GET    | `/api/contacts`             | `Contact[]`                                                                                                    |
| POST   | `/api/contacts`             | `Omit<Contact,'id'>` → `Contact`                                                                               |
| PATCH  | `/api/contacts/:id`         | contact fields → `Contact`                                                                                     |
| DELETE | `/api/contacts/:id`         | HTTP 204                                                                                                       |
| GET    | `/api/privacy`              | `PrivacyState` with mapping counts, retention, services, activity                                              |
| POST   | `/api/privacy/actions`      | `{action: 'clear-local' \| 'clear-expired'}` → `PrivacyState`; `{action:'export'}` → sanitized `PrivacyReport` |
| GET    | `/api/settings`             | `Settings`                                                                                                     |
| PATCH  | `/api/settings`             | `Partial<Settings>` → complete confirmed `Settings`                                                            |
| POST   | `/api/settings/actions`     | `{action: 'delete-chats' \| 'clear-transactions'}` → `{success}`                                               |
| GET    | `/api/security`             | `SecurityState`                                                                                                |
| POST   | `/api/security/pause`       | `{paused: boolean}` → confirmed `SecurityState`                                                                |
| POST   | `/api/security/tests/run`   | `{scenarioId}` → `SecurityResult`                                                                              |

Mutation controls show pending/error states and use returned server values. Backend idempotency keys must be scoped to the authenticated session and operation. The signature endpoint is a boundary contract, not an AI signing implementation. An eventual connector should separate obtaining a signature, authorized broadcasting, and confirmation tracking; no broadcast route is invented here.

## Included UI

- Three-column desktop layout; collapsible mobile navigation and wallet drawer.
- Structured chat, conversation history, new chats, retry, keyboard send, loading feedback, and auto-scroll.
- Reusable proposal cards for ETH/ERC-20 transfers, token approvals, contract calls, and backend-dependent swaps.
- Separate review, confirmation, and wallet-signature request steps; edit prepares a fresh proposal.
- Activity filtering, timeline, and detail dialogs.
- Confirmed permission changes, active grants, revocation, and editable restrictions.
- Phonebook search, details, copy, add/edit/delete, address format validation, and send-to-contact.
- Privacy exposure overview, mapping controls, sanitized exports, and service access overview.
- Typed settings, exports, destructive-action confirmations, and emergency pause/resume.
- Six synthetic Attack Lab fixtures.

## Integration boundaries and demo limitations

All initial balances, addresses, quotes, activity, simulations, keyring/vault statuses, and security results are demonstration data. No real wallet is connected, no blockchain operations run, and no signing or broadcasting occurs in mock mode. Unknown ENS names require a verified address instead of an invented resolution. Test results demonstrate expected UI responses; they are not evidence of production security.

A real backend and EOA wallet connector are required for authenticated ownership, ENS verification, model/RPC operations, policy enforcement, actual signing, broadcasting, and confirmation updates. Server-side wallet/auth changes should refresh wallet state through `walletService`. Spending restrictions are stored through the API; the mock only illustrates the ETH amount limit, not complete policy enforcement.

Appearance choices are saved, but the demo intentionally keeps the supplied light gradient for all preferences. Notification preferences, TTL enforcement, custom gas/slippage execution, and RPC routing require backend integration. Inference-device information is backend managed. Exporting a selected conversation downloads JSON for the user to review/share; there is no public share link or publishing service. Clear-expired mappings is a simulated API operation. Pausing blocks new mock actions/signature requests and never reverses Ethereum transactions.

Privacy reports contain only category counts and sanitized events, never protected values. Chat exports may contain user-entered text and public transaction details; review them before sharing. Private keys and seed phrases are never requested or stored by this app.

## Structure

`src/app` contains shared app state; `components` holds layout, wallet, chat, common controls, and transaction UI; `pages` contains all seven views; `services` contains typed transport contracts; `mocks` contains isolated synthetic API fixtures; `hooks` contains loading state helpers; `styles` holds the reference palette and responsive layout.
