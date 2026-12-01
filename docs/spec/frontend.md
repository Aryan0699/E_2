# Frontend (Vite + React + Wagmi)

## 1. Purpose & scope

The frontend is a single-page React 19 app (Vite 6, TypeScript 5.9, wagmi 3 / viem 2) that is the user's window onto the wallet agent. It lets the user connect a browser wallet, sign in to the core API host (account username/password plus a SIWE wallet signature), chat with the agent over the core WebSocket (multi-chat, rename/delete, up to four image/PDF attachments, per-request Autopay opt-in, optional advanced trace view), review and send execution tickets from their own wallet, manage policy limits and Autopay in Permissions, revoke ERC-20 approvals, and view transaction history and the phonebook. There is no router library: `src/app/router.ts` parses and writes the URL query (`?chat=<id>`, `?page=activity|permissions|phonebook`, `?ticket=<id>[&fromChat=<id>]`) and `AppContext` re-reads it on `popstate`. Every page talks to core (`core: npm run http:minimal` or `http:planned`; the frontend is runtime-agnostic); there is no mock mode.

What changed since the previous revision of this spec: a shared, app-lifetime **execution controller** plus a claim/authorize/report **runner** (`features/execution`), a rewritten `ChatPage` and `useChatSession`, a rewritten `PermissionsPage` (editable policy with password unlock, token approvals, Autopay panel), chat workflow subscriptions, a `RealtimeClient` that multiplexes chat, workflow, trace and ticket traffic with reconnect and resubscribe, the Autopay panel, token-approval revocation UI, chat rename/delete, multi-attachment upload, the seed-word review dialog and the advanced trace mode. The chat-only `ChatSocket` and the ticket SSE/`events.ts` layer are gone from live use (see §11).

| File | Lines | Role |
|---|---:|---|
| [package.json](../../frontend/package.json) | 39 | Scripts (dev/build/typecheck/lint/test) and dependencies |
| [vite.config.ts](../../frontend/vite.config.ts) | 29 | React + Tailwind plugins; dev proxy of `VITE_API_URL` (REST + WS) to `API_PROXY_TARGET` |
| [tsconfig.json](../../frontend/tsconfig.json) | 20 | Strict TS, bundler resolution, `noEmit`, includes `src` + `vite.config.ts` |
| [eslint.config.js](../../frontend/eslint.config.js) | 15 | Flat config: js + typescript-eslint recommended + react-hooks rules |
| [index.html](../../frontend/index.html) | 17 | HTML shell, `#root`, loads `/src/main.tsx` |
| [.env.example](../../frontend/.env.example) | 19 | Documented `VITE_*` / proxy settings |
| [README.md](../../frontend/README.md) | 74 | Run instructions, pages and backend table (partly stale, see §11) |
| [src/main.tsx](../../frontend/src/main.tsx) | 31 | Entry: providers (Wagmi, React Query, AppProvider) + `App` |
| [src/app/AppContext.tsx](../../frontend/src/app/AppContext.tsx) | 41 | Global UI state: route, phonebook-to-chat recipient, toast notice |
| [src/app/router.ts](../../frontend/src/app/router.ts) | 93 | URL-query router: `parseCurrentRoute`, `navigateToChat/Page/Ticket`, `closeTicketToChat` |
| [src/app/App.tsx](../../frontend/src/app/App.tsx) | 70 | Shell: sidebar, always-mounted `LiveChat`, ticket view or page, toast |
| [src/components/layout/Sidebar.tsx](../../frontend/src/components/layout/Sidebar.tsx) | 84 | Page navigation |
| [src/components/chat/StructuredMessage.tsx](../../frontend/src/components/chat/StructuredMessage.tsx) | 49 | Renders one `MessageContent` part |
| [src/components/common/UI.tsx](../../frontend/src/components/common/UI.tsx) | 203 | Shared primitives (EthMark, CopyButton, Badge, Loading, ErrorState, Empty, Modal, Section, Field, downloadJson, shortAddress) |
| [src/config/env.ts](../../frontend/src/config/env.ts) | 53 | Reads `VITE_*`: API URL, WS URL, chains |
| [src/features/auth/session.ts](../../frontend/src/features/auth/session.ts) | 317 | `AuthSession`, legacy SIWE-only `signIn`, `sessionFits`, multi-wallet `sessionStore` (localStorage + sessionStorage) |
| [src/features/auth/useAuthSession.ts](../../frontend/src/features/auth/useAuthSession.ts) | 79 | Hook: session for the connected wallet/chain, activates it, SIWE-only sign-in |
| [src/features/auth/RequireSession.tsx](../../frontend/src/features/auth/RequireSession.tsx) | 30 | Gate for data pages: "sign in on Chat first" |
| [src/features/wallet/wagmi.ts](../../frontend/src/features/wallet/wagmi.ts) | 29 | wagmi config from env chains, `injected()` connector only |
| [src/features/chat/accountSignIn.ts](../../frontend/src/features/chat/accountSignIn.ts) | 96 | Account sign-in: signup? then login then nonce then SIWE |
| [src/features/chat/chatSocket.ts](../../frontend/src/features/chat/chatSocket.ts) | 193 | Older chat-only WS client; unused outside tests (see §11) |
| [src/features/chat/backend.ts](../../frontend/src/features/chat/backend.ts) | 297 | `ChatBackend` interface + live implementation over `RealtimeClient` (send, rename, settings, workflow and trace watchers) |
| [src/features/chat/LiveChat.tsx](../../frontend/src/features/chat/LiveChat.tsx) | 400 | Chat gate: connect wallet, chain check, account sign-in, upload callbacks, wallet menu, `ChatSession` |
| [src/features/chat/useChatSession.ts](../../frontend/src/features/chat/useChatSession.ts) | 378 | Chat state: list/history load, create/delete/rename, send, attachments, seed review, workflow refresh |
| [src/features/realtime/socket.ts](../../frontend/src/features/realtime/socket.ts) | 364 | `RealtimeClient`: one authenticated WS for requests, push events, ticket subscriptions, submitted-step watch, reconnect |
| [src/features/execution/types.ts](../../frontend/src/features/execution/types.ts) | 132 | Ticket / step / simulation / API result types |
| [src/features/execution/api.ts](../../frontend/src/features/execution/api.ts) | 77 | `/execution/tickets/*` REST client (get, claim, authorize, release, submit, recover, reject) |
| [src/features/execution/controller.ts](../../frontend/src/features/execution/controller.ts) | 36 | App-lifetime `executionController`: one job per ticket, per-wallet serialization, start requests |
| [src/features/execution/automatic-start.ts](../../frontend/src/features/execution/automatic-start.ts) | 15 | One-shot automatic wallet-start claim per ticket (sessionStorage) |
| [src/features/execution/runner.ts](../../frontend/src/features/execution/runner.ts) | 236 | `runTicket`: per-step claim, preflight, authorize, wallet send, report, dependency wait |
| [src/features/execution/useTicket.ts](../../frontend/src/features/execution/useTicket.ts) | 137 | Ticket stream, `useTicket`, `watchSubmittedSteps` (bounded receipt verification) |
| [src/features/execution/transaction.ts](../../frontend/src/features/execution/transaction.ts) | 148 | Request to wallet params; request description (swap/approval/wrap/transfer); amount formatting |
| [src/features/execution/labels.ts](../../frontend/src/features/execution/labels.ts) | 86 | Plain-language text for notice / reason / status codes |
| [src/features/execution/ExecutionView.tsx](../../frontend/src/features/execution/ExecutionView.tsx) | 158 | `useExecutionSession` (api + one `RealtimeClient` per token) and ticket screen gate |
| [src/features/execution/ExecutionPanel.tsx](../../frontend/src/features/execution/ExecutionPanel.tsx) | 393 | Review-and-send UI for one ticket, wallet port (wagmi actions), recovery form |
| [src/features/execution/TransactionSteps.tsx](../../frontend/src/features/execution/TransactionSteps.tsx) | 194 | Per-step list with simulation, status, dependency and exclusion display |
| [src/features/execution/SimulationPreview.tsx](../../frontend/src/features/execution/SimulationPreview.tsx) | 53 | Read-only reviewed prepare-only preview (`GET /chat/simulations/:id`) |
| [src/features/execution/TokenApprovals.tsx](../../frontend/src/features/execution/TokenApprovals.tsx) | 211 | Approvals list and wallet-signed revoke (`approve(spender, 0)`) |
| [src/features/execution/execution.css](../../frontend/src/features/execution/execution.css) | 64 | Styles scoped under `.execution-view` |
| [src/features/autopay/api.ts](../../frontend/src/features/autopay/api.ts) | 102 | `/autopay/*` REST client and report types |
| [src/features/autopay/polling.ts](../../frontend/src/features/autopay/polling.ts) | 44 | Non-overlapping 4 s status/results poll |
| [src/features/autopay/sessionId.ts](../../frontend/src/features/autopay/sessionId.ts) | 35 | Autopay session id in sessionStorage |
| [src/features/autopay/AutopayPanel.tsx](../../frontend/src/features/autopay/AutopayPanel.tsx) | 338 | Enable/disable, fund, withdraw, reveal key, result cards |
| [src/hooks/useResource.ts](../../frontend/src/hooks/useResource.ts) | 21 | Generic async loader hook |
| [src/pages/ChatPage.tsx](../../frontend/src/pages/ChatPage.tsx) | 557 | `ChatView`: history modal, rename/delete, composer, attachments, Autopay checkbox, seed dialog, trace toggle |
| [src/pages/ActivityPage.tsx](../../frontend/src/pages/ActivityPage.tsx) | 101 | Transaction history list, refreshed when a submitted step changes |
| [src/pages/PermissionsPage.tsx](../../frontend/src/pages/PermissionsPage.tsx) | 318 | Editable policy with account-password unlock, token approvals, Autopay |
| [src/pages/PhonebookPage.tsx](../../frontend/src/pages/PhonebookPage.tsx) | 554 | Contacts + blocked addresses CRUD |
| [src/services/apiClient.ts](../../frontend/src/services/apiClient.ts) | 65 | `request()` REST helper + `ApiError` |
| [src/services/phonebookService.ts](../../frontend/src/services/phonebookService.ts) | 63 | Phonebook REST calls |
| [src/services/policyService.ts](../../frontend/src/services/policyService.ts) | 45 | Policy REST calls (get, unlock, update, across-wallets) + types |
| [src/services/transactionsService.ts](../../frontend/src/services/transactionsService.ts) | 44 | Transaction history and approvals REST calls + types |
| [src/types/index.ts](../../frontend/src/types/index.ts) | 40 | Shared UI types (Page, Contact, Message, Conversation...) |
| [src/styles/index.css](../../frontend/src/styles/index.css) | 3338 | Global stylesheet (skimmed; much targets removed pages) |
| [src/app/\_\_tests\_\_/router.test.ts](../../frontend/src/app/__tests__/router.test.ts) | 144 | Route parsing and navigation |
| [src/features/auth/\_\_tests\_\_/session.test.ts](../../frontend/src/features/auth/__tests__/session.test.ts) | 167 | `signIn`, `sessionFits`, `sessionStore` multi-wallet behavior |
| [src/features/autopay/\_\_tests\_\_/polling.test.ts](../../frontend/src/features/autopay/__tests__/polling.test.ts) | 61 | Autopay polling stop conditions |
| [src/features/chat/\_\_tests\_\_/chat.test.ts](../../frontend/src/features/chat/__tests__/chat.test.ts) | 507 | `ChatSocket`, live backend, sign-in, uploads, workflow/trace |
| [src/features/execution/\_\_tests\_\_/automatic-start.test.ts](../../frontend/src/features/execution/__tests__/automatic-start.test.ts) | 10 | One-shot start claim |
| [src/features/execution/\_\_tests\_\_/client.test.ts](../../frontend/src/features/execution/__tests__/client.test.ts) | 80 | Execution API client + transaction helpers |
| [src/features/execution/\_\_tests\_\_/controller.test.ts](../../frontend/src/features/execution/__tests__/controller.test.ts) | 27 | Controller job sharing |
| [src/features/execution/\_\_tests\_\_/runner.test.ts](../../frontend/src/features/execution/__tests__/runner.test.ts) | 425 | `runTicket` |
| [src/features/execution/\_\_tests\_\_/transaction-steps.test.tsx](../../frontend/src/features/execution/__tests__/transaction-steps.test.tsx) | 280 | Step list rendering |
| [src/features/realtime/\_\_tests\_\_/socket.test.ts](../../frontend/src/features/realtime/__tests__/socket.test.ts) | 229 | `RealtimeClient` |

Not covered: `package-lock.json` (skipped), `.gitignore`, the local git-ignored `.env`, `dist/`, `tsconfig.tsbuildinfo`.

## 2. Architecture

```
index.html ─► main.tsx
               StrictMode
               └─ WalletProviders  (WagmiProvider + QueryClientProvider, only if wagmiConfig defined)
                  └─ AppProvider   (route from URL query, recipient, notice)
                     └─ App ─► ConnectedApp: useExecutionSession() ─► AppShell
                        │        ├ useAuthSession ── sessionStore (local+sessionStorage), activate(address, chain)
                        │        ├ createExecutionApi(token) ── REST /execution/tickets/*
                        │        ├ RealtimeClient(token) ─ ONE WebSocket per token for everything live
                        │        └ watchSubmittedSteps(client) ─ verifies submitted steps; bumps activityRevision
                        ├─ Sidebar ─ navigateToPage(Chat|Activity|Permissions|Phonebook)
                        ├─ LiveChat (always mounted, hidden off the chat route so a send/workflow survives navigation)
                        │    ├ gates: wallet connect → supported chain → SignInForm (signInWithAccount)
                        │    ├ createLiveChatBackend(client, upload callbacks)   ── WS chat.*, REST /chat/uploads
                        │    │     onTicketReady → executionController.requestStart + navigateToTicket
                        │    │     onSimulationReady → SimulationPreview (prepare-only)
                        │    └ ChatSession ─ useChatSession ─► ChatView (pages/ChatPage.tsx)
                        ├─ ?ticket=<id> ─► ExecutionView ─► ExecutionPanel
                        │      useTicket (WS ticket.subscribe) · wagmi actions (switchChain, sendTransaction, getPublicClient)
                        │      executionController.run ─► runTicket ─► api.claim/authorize/release/submit/recover/reject
                        ├─ Activity    ─ RequireSession ─ GET /chat/transactions
                        ├─ Permissions ─ RequireSession ─ Permissions (policy + unlock) · TokenApprovals · AutopayPanel
                        └─ Phonebook   ─ RequireSession ─ /phonebook/*

  services/apiClient.request ── fetch(`${VITE_API_URL}${path}`, Bearer from sessionStore.load())
  features/execution/api, autopay/api, SimulationPreview, uploads ── Bearer from the hook/prop token
  Dev: browser ─► Vite :5173 ─ proxy /api/* (ws:true, strip "/api") ─► core http://127.0.0.1:8787
```

Design points:

- **One socket.** `useExecutionSession` creates a single `RealtimeClient` per session token; chat requests, workflow and trace subscriptions, ticket subscriptions and the submitted-step watch all share it. A new sign-in (new token) replaces it and `ChatSession` is keyed by token. The comment in `App.tsx` ("no re auth require to call the execution {no websocket drop}") reflects this.
- **Execution is app-lifetime, not view-lifetime.** `executionController` (module-level maps) owns one in-flight `runTicket` per ticket and serializes jobs per `chainId:account`, so navigating away, remounting or opening the same ticket twice never starts a second wallet request.
- **Chat stays mounted.** `LiveChat` is rendered even when the route is Activity/Permissions/ticket (returns UI only when `visible`), so workflow subscriptions and an in-progress `chat.send` persist.

## 3. Public surface & dependencies

### 3a. Backend endpoints / messages used

| Kind | Endpoint / message | Used by |
|---|---|---|
| REST | `POST /auth/signup`, `POST /auth/login` (username/password), `GET /auth/nonce`, `POST /auth/siwe` | `accountSignIn.ts` |
| REST | `GET /auth/nonce`, `POST /auth/login` with a SIWE body | `session.ts` `signIn` via `useAuthSession` (no longer accepted by core, §11) |
| REST | `GET/POST /execution/tickets/:id`, `.../steps/:n`, `.../steps/:n/{claim,authorize,release,recover}`, `.../reject` | `features/execution/api.ts` |
| REST | `GET /chat/transactions?limit=50`, `GET /chat/transactions/approvals` | `transactionsService` |
| REST | `GET /chat/simulations/:id` | `SimulationPreview` |
| REST | `POST /chat/uploads?chatSessionId=` (raw body), `GET /chat/uploads/capacity`, `DELETE /chat/uploads/:id` | `LiveChat` upload callbacks |
| REST | `DELETE /chat/sessions/:id` | `createLiveChatBackend.delete` |
| REST | `GET /policy`, `POST /policy/unlock`, `PUT /policy`, `GET/PUT /policy/across-wallets` | `policyService` |
| REST | `GET /phonebook`, `POST /phonebook/add`, `PUT /phonebook/update`, `DELETE /phonebook/delete`, `GET/POST/DELETE /phonebook/blocked` | `phonebookService` |
| REST | `GET /autopay?chainId`, `POST /autopay/enable`, `/disable`, `GET /autopay/results`, `POST /autopay/reveal/challenge`, `/reveal`, `/withdraw` | `autopay/api.ts` |
| WS | `auth`, `chat.list/create/history/send/cancel/rename`, `chat.settings.get/set`, `chat.seed_review`, `chat.workflow.subscribe/unsubscribe`, `chat.trace.subscribe/unsubscribe` | `backend.ts` via `RealtimeClient.request` |
| WS | `ticket.subscribe/unsubscribe`, `ticket.watch_submitted`, `ticket.verify_step` | `RealtimeClient` |

Not used by the frontend: `GET /auth/me`, `POST /auth/logout`, `/chat/runs/*` (cancel/active run routes), `/health/*`, `GET /chat/transactions/stats/month` and `/chat/transactions/:ticketId/flow` (transaction visualization; no frontend consumer: a grep for graph/visualiz/chart in `frontend/src` finds nothing, so "history graphs" are backend-only today).

### 3b. External libraries

| Library | Version | Use |
|---|---|---|
| react / react-dom | ^19 | UI |
| wagmi | 3.7.11 | Wallet connect, `useSignMessage`, `useSendTransaction`, `useWriteContract`, `wagmi/actions` (`sendTransaction`, `switchChain`, `getPublicClient`) |
| viem | 2.57.19 | `createSiweMessage`, `defineChain`, `formatUnits/Ether`, `parseEther`, ERC-20 ABI |
| @tanstack/react-query | 5.107.1 | Required by wagmi (no app queries of its own) |
| lucide-react | ^0.468 | Icons |
| vite, @tailwindcss/vite, @vitejs/plugin-react, vitest, eslint, typescript | dev | Build, test, lint |

## 4. Per-file reference

### App shell and routing

- **`main.tsx`**: mounts providers. Without a configured chain `wagmiConfig` is undefined; `App` then renders `AppShell` without the execution session and the chat gate shows "Chat is not configured".
- **`router.ts`**: `AppRoute = ticket | page | chat`. `parseCurrentRoute` reads `ticket`/`fromChat`, `page`, `chat`. `navigate*` use `pushState`/`replaceState` and dispatch a synthetic `popstate`. `closeTicketToChat(fromChatId)` returns to the originating chat.
- **`AppContext.tsx`**: `route`, derived `page`, `setPage`, `recipient` (phonebook "send" prefill: `Send 0.1 ETH to <address>`), `notice` toast (auto-dismissed after 5 s in `App.tsx`).
- **`App.tsx`**: skip link, `Sidebar`, mobile top bar, `<main>`; always renders `LiveChat` (hidden when not on Chat), then `ExecutionView` if `route.view === "ticket"` else the selected page.

### Auth and wallet

- **`wagmi.ts`**: chains from `appConfig.chains` via `defineChain`; transports `http(rpcUrl)`; connectors `[injected()]` only (MetaMask/Rabby/Brave). WalletConnect/Coinbase are not configured.
- **`accountSignIn.ts`**: `signInWithAccount`: optional `POST /auth/signup`, `POST /auth/login {username,password}` returning `loginToken`, `GET /auth/nonce` (`nonce, domain, chainIds`), chain must be in `chainIds`, SIWE message (`createSiweMessage`, uri = `window.location.origin`, statement "does not send anything or cost gas"), wallet signs, `POST /auth/siwe {loginToken,message,signature,accountType:"eoa"}`. Maps core codes to messages.
- **`session.ts`**: `AuthSession {token, expiresAt, address, chainId}`. `sessionStore` keeps a map keyed by `address:chainId` and `address` plus `active-key`, `active-address` and a legacy single `session` key, written to **both** localStorage and sessionStorage (§10). `activate(address, chainId)` selects the session for the connected wallet/chain and clears the active keys when none exists, so address-less clients (`apiClient`) cannot use another wallet's token. `sessionFits` requires same address, same chain and more than 5 s of life left. Legacy `signIn` (SIWE-only, posts to `/auth/login`) is retained and tested but obsolete.
- **`useAuthSession.ts`**: reads `useConnection`, activates/loads the stored session on wallet or chain change, listens to `wallet-session-changed` and `storage` events (cross-tab), exposes `signIn`/`signOut` (local clear only).
- **`RequireSession.tsx`**: shows "Sign in first" when `sessionStore.load()` finds nothing; it does not verify the token belongs to the connected wallet.

### Chat

- **`LiveChat.tsx`**: gate order: wagmi reconnecting spinner, connect (one button per connector), supported-chain switch, `SignInForm`, then `ChatSession`. Builds the live backend with upload callbacks: `POST {api}/chat/uploads?chatSessionId=` with `Content-Type: application/octet-stream` and the `File` as body; capacity and discard calls. `onTicketReady` calls `executionController.requestStart(id)` (unless Autopay) and `navigateToTicket`; `onSimulationReady` stores a preview per chat for `SimulationPreview`. `WalletMenu` switches connectors and signs out.
- **`backend.ts`**: `ChatBackend` implementation over `RealtimeClient`. `send` sends `chat.send {chatSessionId,text,executionMode,uploadIds|uploadId,workflowReply?,autopaySessionId?}`, and ends on one of `chat.answer | chat.question | chat.blocked | chat.error`; handles `chat.accepted` (turn id, `advancedMode` flag), `chat.status` (progress labels, `ticket_ready`, `simulation_ready`), `chat.warning`, and `chat.seed_review` (answers via `chat.seed_review {approved}`). A dropped socket during send throws `DELIVERY_UNKNOWN` ("check history") so the user does not blindly retry. `watchWorkflow` subscribes with `chat.workflow.subscribe`, resubscribes after reconnect (300 ms, then 1 s retries), stores the `workflowReply` triple (`workflowId, subtaskId, questionVersion`) while status is `awaiting_user`, de-duplicates by `workflowId:updatedAt`, fires `onTicketReady`/`onSimulationReady` once per id. `watchTrace` pages `chat.trace.subscribe` (500 per batch) and listens for `chat.trace` pushes. `delete` is REST; `rename`, `advancedMode`/`setAdvancedMode` are WS.
- **`useChatSession.ts`**: conversation list (retries 3 times on connection errors), lazy history per chat, route sync, draft chat (id allocated on first send because attachments are chat-scoped), `uploadChatFiles` (capacity check, upload each, discard all on failure), optimistic user message, local title from first 32 characters unless renamed, delete (blocked while a run is active: `SESSION_HAS_ACTIVE_RUN`), rename, `seedReview` promise that resolves false on abort/unmount, background history refresh on workflow updates (skipped while a send is active), per-chat Autopay checkbox reset on chat change.
- **`ChatPage.tsx` (`ChatView`)**: history modal with per-chat actions (rename modal, delete confirmation), composer (auto-grow textarea), attachment picker (`accept=.png,.jpg,.jpeg,.pdf`, at most 4 files, 10 MB total, enforced client-side at `ChatPage.tsx:26-27`; the server enforces its own limits), "Use Autopay for this request" checkbox (disabled unless this tab holds an Autopay session id), seed-word confirmation dialog, Stop button (`AbortController` leading to `chat.cancel`), retry on failure, chat settings modal with the **advanced mode** toggle (`chat.settings.set`), and `TraceToggle` per assistant turn showing streamed trace events (label, status, optional input/output).
- **`StructuredMessage.tsx`**: renders `text`, `warning` ("Security notice"), `clarification`, `tool`, `result` parts; live replies produce only `text`, `warning` and `clarification` (options always `[]`).

### Execution

- **`controller.ts`**: `requestStart/takeStart` (a ticket announced by chat may open the wallet once), `run(start, deps)` returns the existing job for a ticket or chains a new one behind the previous job for the same `chainId:account`; publishes `{busy, progress, outcome}` for `useSyncExternalStore`; an unexpected throw becomes `uncertain_broadcast`.
- **`automatic-start.ts`**: `claimAutomaticStart(id)` marks `execution:auto-start:<id>` in sessionStorage plus memory, so reconnects and rerenders never replay wallet prompts.
- **`runner.ts`**: `runTicket` loops: refetch ticket; stop on final status; pick the first request without a terminal step; if parents (`dependsOn`) are not `confirmed`, report `confirming` progress and poll every second until confirmed or the ticket expires; if the backend already has a hash, move on; if a kept hash exists locally (`execution:<ticket>:step:<n>` = `attemptId:txHash`), report it instead of resending; if a step is in `signing` with no kept hash, return `uncertain_broadcast` (never auto-resend); otherwise switch chain, `claimStep`, optional wallet `preflight`, `authorizeWallet`, wallet `sendTransaction` with the request unchanged, keep the hash, `submitStep` (up to 5 attempts with exponential backoff, network errors only). A user rejection (`UserRejectedRequestError`/4001) calls `releaseClaim(..., walletRejected=true)` and continues with the next independent step; ambiguous errors keep the claim. Hash acknowledgement releases the wallet; receipts settle independently in the backend.
- **`ExecutionPanel.tsx`**: wallet port from `wagmi/actions`; `preflight` uses the configured RPC (`getPublicClient`) to check chain id, balance for value plus gas, pinned gas against estimate, and the pending nonce. Auto-start effect: only for non-Autopay tickets, connected socket, matching signer account, not final, after `takeStart` and `claimAutomaticStart`. Renders totals, exclusions, balance-verification warnings, `TransactionSteps`, manual "Open wallet to sign"/"Continue sending", decline ("Cancel the rest" once something is sent), and a recovery form for a step stuck in `signing` (paste a hash, `POST .../recover`, hash must match `^0x[0-9a-fA-F]{64}$`). Autopay tickets show progress read-only (`canWalletSign` false).
- **`useTicket.ts`**: `openTicketStream`, `refusalStatus` (TICKET_NOT_FOUND 404, TICKET_EXPIRED 410, TOO_MANY_SUBSCRIPTIONS 429, auth codes 401), `useTicket`, and `watchSubmittedSteps` which uses `ticket.watch_submitted` plus `ticket.verify_step` with 1 s growing to 15 s backoff per submitted step and calls `onChange` so Activity refreshes.
- **`TokenApprovals.tsx`**: lists approvals from `GET /chat/transactions/approvals` (non-zero allowances), requires the connected wallet to match the signed-in account and chain, re-reads `allowance` on chain, sends `approve(spender, 0)` through `useWriteContract`, waits for the receipt (60 s) and re-checks allowance.
- **`SimulationPreview.tsx`**: read-only list of the reviewed prepare-only simulation (swap/approval/wrap/transfer descriptions, exclusions, dependencies, call data, fee estimate). Never creates tickets or opens the wallet.

### Autopay

- **`AutopayPanel.tsx`**: needs a session for the connected chain; polls status and results every 4 s (`pollAutopay` stops on `available === false` or auth/disabled errors). Enable asks for a passphrase (12+ characters, confirmed on first use), budget, per-transaction max and duration (1/4/12/24 h); core returns a one-time `sessionId` shown with copy/Done; `setAutopaySessionId` keeps it in sessionStorage. Fund from the connected wallet (`useSendTransaction` to the Autopay address), withdraw (passphrase), and reveal private key (server challenge, wallet signature, passphrase; key shown for 60 s then cleared from React state). Result cards compare attempted, simulated and on-chain outcomes per step.
- **`sessionId.ts`**: pattern `^aps_[A-Za-z0-9_-]{43}$`, sessionStorage key `autopay.sessionId`, listener fan-out.

### Pages and services

- **`PermissionsPage.tsx`**: loads `GET /policy` and `GET /policy/across-wallets`; editors for allowed operations, allowed chains (built-in Mainnet/Sepolia plus custom chain id/name), per-transaction, per-prompt, daily, monthly, gas-cost limits and across-wallet daily/monthly limits. Saves go through `saveWithUnlock`: on `POLICY_PASSWORD_REQUIRED` a modal asks for the account password, `POST /policy/unlock`, then the save is retried (the server grants a five-minute window per the modal text). The retry is abandoned if the signed-in token changed meanwhile. Below: `TokenApprovals` and the Autopay section.
- **`ActivityPage.tsx`**: `GET /chat/transactions`, status filter, row links to `?ticket=`, reloads when `activityRevision` changes.
- **`PhonebookPage.tsx`**: contacts and blocked addresses CRUD via `phonebookService` (rename = add then delete); "send" prefills chat.
- **`apiClient.ts`**: `request()`: `${apiUrl}${path}`, `credentials: "include"`, `Authorization: Bearer` from `sessionStore.load()`, JSON body, and for non-GET an `Idempotency-Key` (caller-supplied or a fresh `randomUUID`). Errors become `ApiError(message, status, code, reason)`.

## 5. Protocols & data formats

### 5.1 REST

All paths are relative to `VITE_API_URL` (default `/api`). Bearer token in `Authorization` on everything except the first three sign-in calls (signup, login, nonce). Execution responses use `ApiResult {ok:true, ticket, steps} | {ok:false, code, retryable, ticket?}`; other routes use plain JSON and `ApiError`.

| Route group | Request carries | Notes |
|---|---|---|
| `/auth/signup`, `/auth/login` | `{username, password}` | password in a JSON body over the configured transport; no token |
| `/auth/nonce` | nothing | returns `nonce`, SIWE `domain`, allowed `chainIds` |
| `/auth/siwe` | `loginToken`, SIWE `message`, `signature`, `accountType` | returns session `token, expiresAt, address, chainId` |
| `/execution/tickets/:id/steps/:n/claim` etc. | Bearer; `{replaces?}`, `{attemptId}`, `{attemptId, walletRejected}`, `{txHash, attemptId}`, `{attemptId, txHash}` | `submit` also retried by the runner |
| `/chat/uploads` | Bearer, `chatSessionId` query, raw file bytes | no filename/MIME sent beyond octet-stream |
| `/policy/unlock` | `{password}` (account password) | enables subsequent `PUT /policy*` |
| `/autopay/enable` | `{chainId, passphrase, budgetWei, maxTxWei, durationMs}` | Autopay passphrase leaves the browser |
| `/autopay/reveal` | `{challengeId, signature, passphrase}` | response contains the Autopay wallet private key |
| `/autopay/withdraw` | `{chainId, passphrase}` | |

### 5.2 WebSocket messages

Envelope client to server: `{id, type, payload}`. URL: `appConfig.wsUrl` (default `ws(s)://<origin>/api/ws`, core `/ws`). The token is sent **in the first message** (`auth`), never in the URL.

| Direction | Type | Notes |
|---|---|---|
| to server | `auth {token}` | first message on each (re)connection; server answers `auth.ok` |
| to server | `chat.list {limit:50}`, `chat.create`, `chat.history {chatSessionId, limit:50}`, `chat.rename {chatSessionId,title}`, `chat.cancel {chatSessionId, turnId}` | replies `chat.list.result`, `chat.created`, `chat.history.result`, `chat.renamed`, `chat.cancelled` |
| to server | `chat.send {chatSessionId, text, executionMode, uploadIds?, workflowReply?, autopaySessionId?}` | replies `chat.accepted`, `chat.status`*, `chat.warning`?, `chat.seed_review`?, then one final |
| from server | `chat.status {event}` | events: `extracting_document`, `firewall`, `planning`, `planned`, `step`, `reviewing`, `answering`, `resumed`, `previous_question_expired`, `ticket_ready`, `simulation_ready` |
| both | `chat.seed_review` / `chat.seed_review.result` | server asks whether possible seed words may continue; client answers `{approved}` |
| to server | `chat.settings.get` / `chat.settings.set {advancedMode}` | reply `chat.settings.result` |
| to server | `chat.workflow.subscribe/unsubscribe {chatSessionId}` | snapshot reply and `chat.workflow.update` pushes (`workflow`: id, status, active subtask, question version, mode, ticket and simulation ids) |
| to server | `chat.trace.subscribe {chatSessionId, turnId, after}` / `unsubscribe {turnId}` | `chat.trace.snapshot` then `chat.trace` pushes |
| to server | `ticket.subscribe/unsubscribe {ticketId}` | `ticket.update` immediately, then every change |
| to server | `ticket.watch_submitted {}`, `ticket.verify_step {ticketId, stepIndex}` | `ticket.submitted {steps, ticketId?}` pushes; verify replies with a `ticket.update` or `error` |
| from server | `error {replyTo?, code, message}` | auth codes (`NOT_AUTHENTICATED`, `TOKEN_INVALID`, `TOKEN_EXPIRED`, `ACTOR_NOT_ALLOWED`) end the session |

**Reconnect (`socket.ts`).** Close codes `4401` and `4410` call `onAuthLost` and do not reconnect. Any other close fails pending chat requests (`DISCONNECTED`), then, only while a ticket subscription or the submitted-step watch exists, reconnects with delay 1 s doubling to 10 s (reset on `auth.ok`) at `socket.ts:325-345`. After `auth.ok` it re-sends pending requests, `ticket.watch_submitted` and `ticket.subscribe` for every non-final ticket. When the last ticket subscriber leaves and nothing else is pending the socket closes ("idle"). Chat-level resubscription is done in `backend.ts` through `onConnection`.

### 5.3 Browser storage

| Storage | Key | Value | Writer / reader |
|---|---|---|---|
| localStorage **and** sessionStorage | `wallet-agent.sessions` | JSON map of `address:chainId` and `address` to `AuthSession {token, expiresAt, address, chainId}` | `sessionStore.save` (`session.ts:244-257`) |
| localStorage and sessionStorage | `wallet-agent.session` | JSON `AuthSession` for the active wallet | `save`, `activate` |
| localStorage and sessionStorage | `wallet-agent.active-key`, `wallet-agent.active-address` | active wallet selector | `save`, `activate` |
| sessionStorage | `autopay.sessionId` | Autopay session id (`aps_...`) | `autopay/sessionId.ts` |
| sessionStorage | `execution:auto-start:<ticketId>` | `"started"` flag | `automatic-start.ts` |
| localStorage (memory fallback) | `execution:<ticketId>:step:<n>` | `<attemptId>:<txHash>` for a hash sent but not yet acknowledged | `ExecutionPanel.pendingStore` via `runTicket` |

Nothing else is stored: no private key, mnemonic, passphrase, password or seed words are written to any storage (verified by grep for `localStorage|sessionStorage` over `frontend/src`: only the five modules above).

### 5.4 Environment variables

| Variable | Default | Read in | Meaning |
|---|---|---|---|
| `VITE_API_URL` | `/api` | `env.ts`, `vite.config.ts` | API host base (path means dev-proxied; full URL means called directly, requires core `HTTP_ALLOWED_ORIGINS`) |
| `API_PROXY_TARGET` | `http://127.0.0.1:8787` | `vite.config.ts` only (not exposed to the browser) | Dev proxy target (REST + WS) |
| `VITE_WS_URL` | derived `<VITE_API_URL>/ws` with `ws:`/`wss:` | `env.ts` | WebSocket URL override |
| `VITE_CHAIN_IDS` | `""` (no chains: wagmi disabled) | `env.ts` | Comma-separated chain ids |
| `VITE_RPC_URL_<id>` | none (chain skipped with a warning) | `env.ts` | RPC URL per chain, used by wagmi transports and preflight |
| `VITE_CHAIN_NAME_<id>` | `Chain <id>` | `env.ts` | Display name |
| `VITE_CHAIN_SYMBOL_<id>` | `ETH` | `env.ts` | Native symbol (decimals fixed at 18) |

## 6. Interactions with other modules

1. **Sign in (Chat).** Connect injected wallet (wagmi) then chain must be one of `VITE_CHAIN_IDS` then `SignInForm` then `signInWithAccount` (signup?, login, nonce, SIWE signature in the wallet, `/auth/siwe`) then `sessionStore.save` (§5.3) then `useAuthSession` picks it up, `useExecutionSession` builds the API client and `RealtimeClient`. The session is bound to address and chain; switching chains in the wallet makes the stored session not fit until the user signs in again on that chain.
2. **Chat turn.** `ChatView.send` then optional `backend.create()` then `uploadChatFiles` then `chat.send` (core ownership check, firewall, runtime). Status labels stream; `ticket_ready`/`simulation_ready` events or later workflow updates trigger navigation/preview. For the planned runtime, later subtasks continue after the original `chat.send` returned; `watchWorkflow` pushes cause a history refresh and, for `awaiting_user`, remember the `workflowReply` so the next user message answers the right question.
3. **Wallet execution.** A `ticket_ready` event calls `requestStart` and navigates to `?ticket=<id>&fromChat=<chat>`. `ExecutionPanel` subscribes, and when the connected account equals the ticket signer, `executionController.run` starts `runTicket`. Each step: claim, preflight against the RPC, authorize, wallet confirmation, report hash. Dependent steps (approvals, swaps) wait until their parents are `confirmed` in backend state. Receipt verification is the backend's (`ticket.verify_step` only asks for a bounded check).
4. **Autopay execution.** The chat checkbox sets `executionMode: "autopay"` and sends `autopaySessionId` read from sessionStorage in the WS payload (not in the text). Autopay tickets show up in the ticket view read-only and as result cards in Permissions.
5. **Prepare-only review.** `simulation_ready` renders `SimulationPreview`: no ticket, no wallet.
6. **Policy.** Permissions edits go through `PUT /policy` guarded by `POLICY_PASSWORD_REQUIRED` unlock. Core, not the browser, enforces limits.
7. **Phonebook/Activity.** As before: phonebook CRUD (core scopes per user/wallet), Activity lists tickets and links to the review screen.

## 7. Error model

| Source | How it surfaces |
|---|---|
| `apiClient` non-2xx | `ApiError(message = reason ?? message ?? "Request failed (N)")` leading to `useResource.error` and `ErrorState` with Retry; policy errors use `permission-feedback`. |
| Not signed in (data pages) | `RequireSession` message instead of a 401. |
| Sign-in | `SignInError` messages mapped from core codes, wallet decline message, or "Sign-in failed. Is the API running?". |
| Chat WS | `ChatRequestError` from `error` replies, drops, `chat.error`: `ChatView.error` + Retry (preserves `executionMode` and files). `DELIVERY_UNKNOWN` shows "Check conversation history" and offers no retry. Auth close/error codes call `signOut`. Aborts are not errors. |
| Ticket WS | Refusal mapped by `refusalStatus`: 401 "Please sign in..."; other "This request does not exist, or it is not yours."; disconnect shows "Reconnecting..." and resubscribes. |
| Execution runner | Outcomes: `succeeded`, `submitted`, `paused`, `failed`, `rejected_in_wallet`, `refused {code}`, `wrong_account`, `preflight_failed`, `uncertain_broadcast`, `report_failed` (hash kept), `not_for_ticket`, shown through `labels.ts`. |
| Wallet | User rejection releases the claim; other errors keep the claim and show an uncertain-broadcast notice (never auto-resent). |
| Autopay | `AutopayApiError` codes mapped in `describe()`. |

## 8. Tests

Run with `npm test` (`vitest run`); sockets and `fetch` are fakes. Files: router, session store, autopay polling, chat/backend/sign-in/uploads, automatic-start, execution client, controller, runner, transaction steps, realtime socket (see §1 table for line counts). No page-level or `AutopayPanel`/`PermissionsPage` component tests exist.

## 9. Notes & observations

- Wallet signing is never done by the app: the app builds `SendParameters` from the backend ticket request unchanged (`toSendParameters`) and the wallet shows its own confirmation.
- `ChatView` retains an `idempotencyKey` notion but the WS `chat.send` has no such field; a retry is a new turn.
- `StructuredMessage` kinds `tool` and `result` are never produced by the live backend.

## 10. What the browser holds and sends

**Wallet connection (wagmi).** `wagmi.ts` configures only the `injected()` connector, so the connection is an EIP-1193 provider in the user's browser extension. The app learns the account address and chain id; it never receives keys. React Query is present only because wagmi needs it. wagmi's default storage persists its own connection state (connector id, last account) in browser storage; that is wagmi behavior, not app code. Public RPC URLs from `VITE_RPC_URL_<id>` are used by wagmi transports and by the runner's preflight (`eth_getBalance`, `eth_estimateGas`, `eth_getTransactionCount`, `eth_chainId`, `eth_gasPrice`), so the user's address is visible to that RPC provider.

**Where the user's signing happens.** All user signatures happen in the wallet extension:
- SIWE login message: `useSignMessage().signMessageAsync` (`LiveChat.tsx`, `useAuthSession.ts`).
- Transactions: `sendTransaction` from `wagmi/actions` (`ExecutionPanel.tsx`), funding the Autopay wallet (`useSendTransaction`), token revocation (`useWriteContract`), Autopay reveal challenge signature.
The frontend never sees, derives or holds the user's wallet private key or seed. It does not sign transactions itself.

**The one exception: Autopay key reveal.** The Autopay wallet is a separate server-held key (not the user's wallet). `POST /autopay/reveal` returns `{address, privateKey}` (`autopay/api.ts:98-99`); `AutopayPanel.tsx:137-138` puts it in React state (`revealed`), renders it, and clears it after 60 s (`REVEAL_VISIBLE_MS`, line 11) or on "Hide". It is not written to storage, but it is in page memory and the DOM while shown and is user-selectable/copyable. There is no key **import** path in the frontend (verified: no private-key or mnemonic input anywhere; grep for `privateKey` finds only the reveal flow). The only secrets the user types are the account password (sign-in, policy unlock), the Autopay passphrase (enable, withdraw, reveal; cleared from state after use) and, if they choose, seed words in a chat message (the server firewall detects these and `chat.seed_review` asks the user to confirm before they continue).

**Tokens and secrets in storage.**
- Session (bearer) token: stored as plain JSON in **both localStorage and sessionStorage** (`session.ts:244-257`), including a multi-wallet map. It therefore survives tab close/browser restart and is readable by any script on the origin (XSS) and by other tabs. Expiry is checked client-side; sign-out only clears storage locally.
- Autopay session id: **sessionStorage only** (`sessionId.ts:5,20`), removed on disable, withdraw or when the server reports Autopay off. It is sent in the `chat.send` WS payload (`autopaySessionId`) only when the request opted into Autopay, never inside the prompt text; the code comment states the assistant never sees it. It is shown once in the UI after enabling, with a copy button, so the user can paste it into another tab.
- Pending wallet hash (`attemptId:txHash`) in localStorage: not secret (public chain data) but is a control record that stops a double send after reload.
- No password, passphrase, private key, seed, username or `loginToken` is persisted.

**Which requests carry what.**
| Request | Credential | Other sensitive content |
|---|---|---|
| `/auth/signup`, `/auth/login` | none | username, password (JSON body) |
| `/auth/nonce` | none | none |
| `/auth/siwe` | `loginToken` in body | SIWE message and wallet signature |
| REST via `apiClient` (policy, phonebook, transactions) | `Authorization: Bearer <session token>`, `credentials: include`, `Idempotency-Key` on non-GET | contact addresses; policy values; `/policy/unlock` account password |
| `/execution/*`, `/chat/simulations`, `/chat/uploads`, `/autopay/*` | `Authorization: Bearer` (token passed explicitly) | tx hashes, raw attachment bytes, Autopay passphrase/budget |
| WebSocket | token in first `auth` message (not URL) | chat text, `autopaySessionId`, upload ids, seed-review decision |
The token is never placed in a URL (comment in `session.ts`; all uses are headers or the WS auth payload). Cookies are never set by the app; `credentials: "include"` is sent but core issues none that this code reads.

**VITE_* exposure.** Every `VITE_*` value is compiled into the public bundle: `VITE_API_URL`, `VITE_WS_URL`, `VITE_CHAIN_IDS`, `VITE_RPC_URL_<id>`, `VITE_CHAIN_NAME_<id>`, `VITE_CHAIN_SYMBOL_<id>`. These must be treated as public: an RPC URL with an embedded API key would be disclosed to every visitor. `API_PROXY_TARGET` has no `VITE_` prefix and is used only by `vite.config.ts` (Node) at dev time. No model key, vault key, database key or Etherscan key is referenced by frontend code.

## 11. Known issues / limitations

Verified against the code at the time of writing (branch `single_agent_and_planner_agent`). Items marked [security] are forwarded to the security analysis.

1. [security] **Bearer token persisted in localStorage and sessionStorage.** `features/auth/session.ts:218-220` (`activate`) and `:244-257` (`save`) write the token (and a map of every signed-in wallet's token) to both stores. A single XSS, malicious extension content script or shared machine gives a long-lived credential; sign-out does not invalidate it server-side (`POST /auth/logout` is never called).
2. [security] **Autopay private key is delivered to the browser.** `autopay/api.ts:98-99` and `AutopayPanel.tsx:137-138`. Gated by server challenge + wallet signature + passphrase, shown 60 s, but it lives in JS memory and DOM and can be copied into clipboard history.
3. [security] **Autopay passphrase and account password are sent to the server in plain JSON bodies** (`autopay/api.ts:91,98,100`; `policyService.ts:33`; `accountSignIn.ts:60-63`). Transport security (TLS) depends entirely on deployment; the dev proxy is plain HTTP.
4. [security] **Autopay session id can be copied out** (`AutopayPanel.tsx` "fresh" box with Copy) and pasted into another tab (`usePasted`). It is the only thing that unlocks the Autopay wallet per `sessionId.ts:1-3`; sessionStorage scope limits it to the tab but not to XSS.
5. [security] **Unsolicited navigation and wallet start from background events.** `LiveChat.tsx:78` calls `navigateToTicket` and `requestStart` for every new ticket id in a workflow update, even if the user is on another page; `ExecutionPanel.tsx:119-123` then opens the wallet automatically once the signer account matches. Mitigated by the one-shot claim (`automatic-start.ts`) and the wallet's own confirmation, but the user does not click to start.
6. **Ticket-screen sign-in cannot succeed.** `useAuthSession.ts:46-53` uses legacy `session.ts:41-81`, which posts `{message, signature, accountType}` to `/auth/login`; core's `/auth/login` expects username/password and SIWE moved to `/auth/siwe` with a `loginToken` (`core/src/http/controllers/auth.controller.ts:19-59`). `ExecutionView.tsx:108-115` still shows this "Sign in with your wallet" button; it only works when a Chat sign-in session already exists. `frontend/README.md` documents the same limitation.
7. **Session bound to chain.** `sessionFits` and `activate` key sessions by `address:chainId` (`session.ts:77-90,121-210`), so switching the wallet chain (for a multi-chain ticket) leaves the app without a fitting session until the user signs in again on that chain. A runner step on another chain calls `switchChain` (`runner.ts`); the ticket's own session was issued for its original chain, so continuing a multi-chain workflow may require a fresh sign-in.
8. **`Idempotency-Key` is meaningless.** `apiClient.ts:36-38` generates a new random key per call and core never reads it (no match in `core/src/http`); core's CORS `allowedHeaders` (`core/src/http/app.ts:70`) lacks it, so a cross-origin `VITE_API_URL` deployment would fail preflight on every mutation.
9. **Dead/duplicate code.** `features/chat/chatSocket.ts` (193 lines) and its `ChatRequestError` duplicate `realtime/socket.ts`; only tests import it. `Section`, `downloadJson` in `UI.tsx`; `ExecutionApi.headers`; message kinds `tool`/`result`; much of `styles/index.css` targets removed pages.
10. **Stale comments/docs.** `backend.ts:98` references `VITE_CHAT_MODE` (not read); `types.ts` "SSE `ticket` event"; `frontend/README.md` still describes an approve step and read-only Permissions.
11. **No frontend for transaction history graphs.** Backend routes `/chat/transactions/stats/month` and `/:ticketId/flow` exist (`core/src/http/app.ts:127`), the frontend does not call them.
12. **Client-side attachment limits are advisory.** 4 files / 10 MB are enforced only in `ChatPage.tsx:26-27,350-360`; the server must enforce its own (see the attachments spec). Files are uploaded with `application/octet-stream`; type filtering is by extension in the file picker only.
13. **`RequireSession` does not check wallet match** (`RequireSession.tsx:12`), so data pages can render for a token belonging to a different wallet than the one now connected until `activate` updates storage.
14. **Persistent hash store is per-browser.** `execution:<ticket>:step:<n>` lives in this browser's localStorage; if the user sends from a different browser after a crash, only the manual recovery form (`ExecutionPanel.tsx:175-195`) can reconcile a `signing` step. The runner deliberately returns `uncertain_broadcast` rather than resending.
15. **Single connector.** Only `injected()` is configured (`wagmi.ts:25`); hardware-wallet or WalletConnect flows depend on the extension.
16. **RPC privacy.** Preflight uses the public `VITE_RPC_URL_<id>` from the browser (`ExecutionPanel.tsx` preflight), leaking the user's address and transaction parameters to that provider independent of core's RPC.
17. **Module-level execution state is not cleared on sign-out** (`controller.ts` maps), so a stale job result can remain visible for a ticket id after switching accounts in the same tab.
