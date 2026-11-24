# Frontend (Vite + React + Wagmi)

## 1. Purpose & scope

The frontend is a single-page React 19 app (Vite 6, TypeScript 5.9, wagmi 3 / viem 2) that is the user's window onto the wallet agent. It lets the user connect a browser wallet, sign in to the core API host (username/password plus a SIWE wallet signature), chat with the agent over the core WebSocket, review and send execution tickets from their own wallet (approve → wallet `sendTransaction` per step → report the hash → wait for live confirmation), and view their transaction history, policy limits and phonebook. There is no router library: navigation is an in-memory `Page` state plus a `?ticket=<id>` query parameter that opens the review-and-send screen. Every page talks to core (`core: npm run http`); there is no mock mode.

| File | Lines | Role |
|---|---:|---|
| [package.json](../../frontend/package.json) | 39 | Scripts (dev/build/typecheck/lint/test) and dependencies |
| [vite.config.ts](../../frontend/vite.config.ts) | 29 | React + Tailwind plugins; dev proxy of `VITE_API_URL` (REST + WS) to `API_PROXY_TARGET` |
| [tsconfig.json](../../frontend/tsconfig.json) | 20 | Strict TS, bundler resolution, `noEmit`, includes `src` + `vite.config.ts` |
| [eslint.config.js](../../frontend/eslint.config.js) | 15 | Flat config: js + typescript-eslint recommended + react-hooks rules |
| [index.html](../../frontend/index.html) | 17 | HTML shell, `#root`, loads `/src/main.tsx` |
| [.env.example](../../frontend/.env.example) | 17 | Documented `VITE_*` / proxy settings |
| [README.md](../../frontend/README.md) | 71 | Run instructions, pages ↔ backend table |
| [src/main.tsx](../../frontend/src/main.tsx) | 31 | Entry: providers (Wagmi, React Query, AppProvider) + `App` |
| [src/app/AppContext.tsx](../../frontend/src/app/AppContext.tsx) | 28 | Global UI state: current page, phonebook→chat recipient, toast notice |
| [src/app/App.tsx](../../frontend/src/app/App.tsx) | 68 | Shell: sidebar, mobile top bar, page switch, ticket screen, toast |
| [src/components/layout/Sidebar.tsx](../../frontend/src/components/layout/Sidebar.tsx) | 84 | Navigation between the four pages |
| [src/components/chat/StructuredMessage.tsx](../../frontend/src/components/chat/StructuredMessage.tsx) | 49 | Renders one `MessageContent` part |
| [src/components/common/UI.tsx](../../frontend/src/components/common/UI.tsx) | 202 | Shared primitives (EthMark, CopyButton, Badge, Loading, ErrorState, Empty, Modal, Section, Field, downloadJson, shortAddress) |
| [src/config/env.ts](../../frontend/src/config/env.ts) | 53 | Reads `VITE_*`: API URL, WS URL, chains |
| [src/features/auth/session.ts](../../frontend/src/features/auth/session.ts) | 121 | `AuthSession`, SIWE-only `signIn`, `sessionFits`, `sessionStore` (sessionStorage) |
| [src/features/auth/useAuthSession.ts](../../frontend/src/features/auth/useAuthSession.ts) | 66 | Hook: session for the connected wallet + SIWE-only sign-in |
| [src/features/auth/RequireSession.tsx](../../frontend/src/features/auth/RequireSession.tsx) | 30 | Gate for data pages: "sign in on Chat first" |
| [src/features/chat/accountSignIn.ts](../../frontend/src/features/chat/accountSignIn.ts) | 96 | Account sign-in: signup? → login → nonce → SIWE |
| [src/features/chat/chatSocket.ts](../../frontend/src/features/chat/chatSocket.ts) | 175 | `ChatSocket`: request/response client for `chat.*` over WS |
| [src/features/chat/backend.ts](../../frontend/src/features/chat/backend.ts) | 120 | `ChatBackend` interface + live implementation over `ChatSocket` |
| [src/features/chat/LiveChat.tsx](../../frontend/src/features/chat/LiveChat.tsx) | 191 | Chat page gate: connect wallet → sign in → `ChatView` |
| [src/features/execution/types.ts](../../frontend/src/features/execution/types.ts) | 134 | Ticket / step / simulation / API result types |
| [src/features/execution/api.ts](../../frontend/src/features/execution/api.ts) | 68 | `/execution/tickets/*` REST client |
| [src/features/execution/events.ts](../../frontend/src/features/execution/events.ts) | 54 | Ticket stream over `RealtimeClient`; refusal code → HTTP-ish status |
| [src/features/execution/useTicket.ts](../../frontend/src/features/execution/useTicket.ts) | 55 | Hook: live ticket state + `waitFor(predicate)` |
| [src/features/execution/runner.ts](../../frontend/src/features/execution/runner.ts) | 192 | `runTicket`: approve + send each step + report + wait |
| [src/features/execution/transaction.ts](../../frontend/src/features/execution/transaction.ts) | 94 | Request → wallet params; request description; amount formatting |
| [src/features/execution/labels.ts](../../frontend/src/features/execution/labels.ts) | 74 | Plain-language text for notice / reason / status codes |
| [src/features/execution/ExecutionView.tsx](../../frontend/src/features/execution/ExecutionView.tsx) | 149 | Ticket screen gate: wallet → SIWE → ticket id → `ExecutionPanel` |
| [src/features/execution/ExecutionPanel.tsx](../../frontend/src/features/execution/ExecutionPanel.tsx) | 348 | Review-and-send UI for one ticket |
| [src/features/execution/execution.css](../../frontend/src/features/execution/execution.css) | 40 | Styles scoped under `.execution-view` |
| [src/features/realtime/socket.ts](../../frontend/src/features/realtime/socket.ts) | 225 | `RealtimeClient`: auth, `ticket.subscribe`, reconnect with backoff |
| [src/features/wallet/wagmi.ts](../../frontend/src/features/wallet/wagmi.ts) | 29 | wagmi config from env chains, injected connector |
| [src/hooks/useResource.ts](../../frontend/src/hooks/useResource.ts) | 21 | Generic async loader hook |
| [src/pages/ChatPage.tsx](../../frontend/src/pages/ChatPage.tsx) | 335 | `ChatPage` (→ `LiveChat`) and `ChatView` (chat UI) |
| [src/pages/ActivityPage.tsx](../../frontend/src/pages/ActivityPage.tsx) | 85 | Transaction history list |
| [src/pages/PermissionsPage.tsx](../../frontend/src/pages/PermissionsPage.tsx) | 92 | Read-only policy limits |
| [src/pages/PhonebookPage.tsx](../../frontend/src/pages/PhonebookPage.tsx) | 546 | Contacts + blocked addresses CRUD |
| [src/services/apiClient.ts](../../frontend/src/services/apiClient.ts) | 65 | `request()` REST helper + `ApiError` |
| [src/services/phonebookService.ts](../../frontend/src/services/phonebookService.ts) | 63 | Phonebook REST calls |
| [src/services/policyService.ts](../../frontend/src/services/policyService.ts) | 33 | Policy REST calls + types |
| [src/services/transactionsService.ts](../../frontend/src/services/transactionsService.ts) | 34 | Transaction history REST call + types |
| [src/types/index.ts](../../frontend/src/types/index.ts) | 38 | Shared UI types (Page, Contact, Message, Conversation…) |
| [src/styles/index.css](../../frontend/src/styles/index.css) | 2815 | Global stylesheet (skimmed; see §4) |
| [src/features/auth/\_\_tests\_\_/session.test.ts](../../frontend/src/features/auth/__tests__/session.test.ts) | 76 | Tests for SIWE `signIn`, `sessionFits` |
| [src/features/chat/\_\_tests\_\_/chat.test.ts](../../frontend/src/features/chat/__tests__/chat.test.ts) | 211 | Tests for `ChatSocket`, live backend, account sign-in |
| [src/features/execution/\_\_tests\_\_/client.test.ts](../../frontend/src/features/execution/__tests__/client.test.ts) | 80 | Tests for execution API client + transaction helpers |
| [src/features/execution/\_\_tests\_\_/runner.test.ts](../../frontend/src/features/execution/__tests__/runner.test.ts) | 287 | Tests for `runTicket` |
| [src/features/realtime/\_\_tests\_\_/socket.test.ts](../../frontend/src/features/realtime/__tests__/socket.test.ts) | 190 | Tests for `RealtimeClient` |

Not covered: `package-lock.json` (skipped), `.gitignore` (ignores `node_modules/`, `dist/`, `*.tsbuildinfo`, `.env`), the local, git-ignored `.env`, and the empty `tsconfig.tsbuildinfo`.

## 2. Architecture

```
index.html ─► main.tsx
               StrictMode
               └─ WalletProviders  (WagmiProvider + QueryClientProvider, only if wagmiConfig defined)
                  └─ AppProvider   (page, recipient, notice)
                     └─ App
                        ├─ Sidebar ──────────── setPage(Chat|Activity|Permissions|Phonebook)
                        ├─ mobile-topbar
                        ├─ <main>
                        │   ├─ ?ticket=<id> ─► ExecutionView ─► SignedInExecution
                        │   │                    ├ useAuthSession (SIWE-only sign-in, sessionStore)
                        │   │                    ├ createExecutionApi ── REST /execution/tickets/*
                        │   │                    ├ RealtimeClient ────── WS  auth, ticket.subscribe/unsubscribe
                        │   │                    └ ExecutionPanel
                        │   │                        ├ useTicket ─► openTicketStream ─► RealtimeClient
                        │   │                        ├ wagmi: useConnection/useConnect/useSwitchChain/useSendTransaction
                        │   │                        └ runTicket (runner.ts) ─► api.approve / submitStep / reject
                        │   ├─ Chat ─► ChatPage ─► LiveChat ─► LiveChatWithWallet
                        │   │             ├ SignInForm ─► signInWithAccount ── REST /auth/signup, /auth/login,
                        │   │             │                                      /auth/nonce, /auth/siwe
                        │   │             ├ ChatSocket ───────────────────── WS  auth, chat.*
                        │   │             └ ChatView(backend=createLiveChatBackend(socket))
                        │   │                  └ StructuredMessage per content part
                        │   ├─ Activity ─► RequireSession ─► Activity ─ transactionsService ─ GET /chat/transactions
                        │   ├─ Permissions ► RequireSession ► Permissions ─ policyService ─ GET /policy, /policy/across-wallets
                        │   └─ Phonebook ─► RequireSession ─► Phonebook ─ phonebookService ─ /phonebook/*
                        └─ toast (notice, auto-dismiss 5 s)

  services/apiClient.request ── fetch(`${VITE_API_URL}${path}`, Bearer from sessionStore)
  features/execution/api      ── fetch(`${VITE_API_URL}/execution/...`, Bearer from useAuthSession)
  sessionStore (sessionStorage "wallet-agent.session") is the single token source shared by all of the above.

  Dev: browser ─► Vite :5173 ─ proxy /api/* (ws:true, strip "/api") ─► core http://127.0.0.1:8787
```

Two independent WebSocket connections can exist at once: one `ChatSocket` (chat page) and one `RealtimeClient` (ticket screen), both to `appConfig.wsUrl`, each authenticating with the same session token.

## 3. Public surface & dependencies

### 3a. Backend endpoints / messages used

| Kind | Endpoint / message | Used by |
|---|---|---|
| REST | `POST /auth/signup`, `POST /auth/login`, `GET /auth/nonce`, `POST /auth/siwe` | `accountSignIn.ts` (chat sign-in) |
| REST | `GET /auth/nonce`, `POST /auth/login` (with SIWE body) | `session.ts` `signIn` (ticket-screen sign-in; see mismatch §9) |
| REST | `GET /chat/transactions?limit=50` | `transactionsService` |
| REST | `GET /policy`, `GET /policy/across-wallets` | `policyService` |
| REST | `GET /phonebook`, `POST /phonebook/add`, `PUT /phonebook/update`, `DELETE /phonebook/delete`, `GET/POST/DELETE /phonebook/blocked` | `phonebookService` |
| REST | `POST /execution/tickets/:id/approve`, `POST …/steps/:n`, `POST …/reject` (`GET /execution/tickets/:id` implemented in client but unused) | `features/execution/api.ts` |
| WS | `auth`, `chat.list`, `chat.create`, `chat.history`, `chat.send`, `chat.cancel` | `ChatSocket` / live chat backend |
| WS | `auth`, `ticket.subscribe`, `ticket.unsubscribe` | `RealtimeClient` |

Server definitions: [core/src/http/app.ts](../../core/src/http/app.ts), [core/src/http/routes/](../../core/src/http/routes/), [core/src/http/ws/protocol.ts](../../core/src/http/ws/protocol.ts), [core/src/execution/http/execution-http.ts](../../core/src/execution/http/execution-http.ts).

### 3b. External libraries

| Library | Version | Use |
|---|---|---|
| react / react-dom | ^19.0.0 | UI |
| wagmi | 3.7.11 | `createConfig`, `injected`, `http`, hooks `useConnection`, `useConnect`, `useConnectors`, `useSignMessage`, `useSwitchChain`, `useSendTransaction` |
| viem | 2.57.19 | `defineChain`, `createSiweMessage` (`viem/siwe`), `decodeFunctionData`, `erc20Abi`, `formatUnits`, `formatEther`, `getAddress`, `isAddressEqual` |
| @tanstack/react-query | 5.107.1 | `QueryClient` required by `WagmiProvider` (no app queries) |
| lucide-react | ^0.468.0 | Icons |
| tailwindcss + @tailwindcss/vite | ^4 | Imported in `index.css` (`@import "tailwindcss"`, `@theme`); components use custom class names |
| vite, @vitejs/plugin-react | ^6, ^4.3 | Dev server / build |
| vitest | ^3 | Tests (`vitest run`), using `node:assert/strict` |
| eslint 9, typescript-eslint 8, eslint-plugin-react-hooks 5, globals, prettier | dev | Lint/format (`eslint-plugin-react-refresh` installed but not configured) |

No routing library is used.

## 4. Per-file reference

### Config / tooling

**package.json** — scripts: `dev` = `vite --host 0.0.0.0`; `build` = `tsc -b && vite build`; `typecheck` = `tsc -b`; `lint` = `eslint .`; `test` = `vitest run`. `"type": "module"`, private.

**vite.config.ts** — `defineConfig(({mode}) => …)`: `loadEnv(mode, cwd, "")`; `prefix = (VITE_API_URL || "/api")` without trailing slashes; `target = API_PROXY_TARGET || "http://127.0.0.1:8787"`. If `prefix` starts with `/`, `server.proxy[prefix] = { target, ws: true, changeOrigin: true, rewrite: path => path.slice(prefix.length) || "/" }` (so `/api/ws` → `/ws`, `/api/phonebook` → `/phonebook`). A full-URL `VITE_API_URL` disables the proxy.

**tsconfig.json** — ES2022, `moduleResolution: Bundler`, `allowImportingTsExtensions`, `strict`, `noUnusedLocals/Parameters`, `jsx: react-jsx`, `types: ["vite/client"]`. Execution files import with `.js` suffixes (`./types.js`), which bundler resolution maps to `.ts`.

**eslint.config.js** — ignores `dist`; `js.configs.recommended`, `tseslint.configs.recommended`; for `**/*.{ts,tsx}` browser+node globals and `react-hooks` recommended rules.

**index.html** — `lang="en"`, `theme-color #e9eef9`, description "Your Ethereum wallet, with your control and approval.", title "Ethereum AI Wallet Agent", `<div id="root">`, module script `/src/main.tsx`.

**.env.example** — `VITE_API_URL=/api`, `API_PROXY_TARGET=http://127.0.0.1:8787`, commented `VITE_WS_URL=`, `VITE_CHAIN_IDS=31337`, `VITE_RPC_URL_31337=http://127.0.0.1:8545`, `VITE_CHAIN_NAME_31337=Local Anvil`, commented `VITE_CHAIN_SYMBOL_31337=ETH`. Notes: sign-in works only on chains in core's `AUTH_CHAIN_IDS`; a full API URL requires core's `HTTP_ALLOWED_ORIGINS` to list the app origin.

**README.md** — Node 22+; pages ↔ backend table; requires core `HTTP_ALLOWED_ORIGINS`, `AUTH_SIWE_DOMAIN=localhost:5173`, `AUTH_CHAIN_IDS`. States wallet balances, privacy controls, settings and security lab pages were removed.

### src/main.tsx
- `queryClient = new QueryClient()` (module level).
- `WalletProviders({children})` (internal): if `wagmiConfig` is undefined renders children bare; else wraps in `WagmiProvider config={wagmiConfig}` + `QueryClientProvider`.
- Renders `<StrictMode><WalletProviders><AppProvider><App/></AppProvider></WalletProviders></StrictMode>` into `#root`; imports `styles/index.css`.
- Edge: without wagmi provider, any wagmi hook would throw; `LiveChat` and `ExecutionView` check `wagmiConfig` first and render a "No chain is configured" notice instead.

### src/app/AppContext.tsx
- `useAppState()` (internal): `page: Page` (default `"Chat"`), `recipient: string` ("Set by the phonebook's send action; the chat prefills its input with it"), `notice: string`; `notify(text)` = `setNotice(text)`. Returns `{page, setPage, recipient, setRecipient, notice, setNotice, notify}`.
- `AppProvider({children})`: provides the state.
- `useApp()`: returns context; throws `Error("Missing AppProvider")` outside the provider.

### src/app/App.tsx
- `App()` (default export). State: `nav` (mobile sidebar open), `ticketOpen` (initialised to `ticketIdFromUrl() !== ""`), `shownPage` (tracks `page`).
- Render-time sync: when `page !== shownPage`, sets `shownPage = page` and `ticketOpen = false` (choosing a different page leaves the ticket screen; choosing the current page again does not).
- Effect `[ticketOpen]`: when closed and the URL still has `?ticket=`, `history.replaceState(null, "", pathname)`.
- Effect `[notice]`: auto-clears notice after 5000 ms.
- Renders: skip link → `#main`; `Sidebar open={nav}`; mobile top bar (menu button, title); `<main id="main">` with class `main chat-main` (Chat without ticket) else `main secondary-main`; content = `ExecutionView onClose` (ticket open) | `ChatPage` | `<div className="page-content" key={page}>` with Activity/Permissions/Phonebook; toast `role="status"` with dismiss button when `notice` is set.

### src/components/layout/Sidebar.tsx
- `links` constant: Chat (MessageCircle), Activity (Activity), Permissions (Layers), Phonebook (BookUser).
- `Sidebar({open, onClose})`: uses `useApp().page/setPage`. Renders a scrim button (closes), `<aside class="sidebar [mobile-open]">` with decorative "traffic lights", mobile close button, brand button (→ `setPage("Chat")`, close), nav buttons (`aria-current="page"` on active, active dot), footer "Connected workspace / Your approvals stay in your wallet" and a "Ethereum AI · v1.0" text button that only calls `onClose`. No API calls.

### src/components/chat/StructuredMessage.tsx
- `StructuredMessage({content, onReply})` switches on `content.kind`:
  - `text` → `.message-bubble` with text.
  - `warning` → `.message-bubble.warning` with AlertTriangle, heading "Security notice", text.
  - `tool` → `.tool-status` with name + status.
  - `clarification` → bubble "A little more detail", text, one button per `options[i]` calling `onReply(option)`.
  - `result` → bubble with CheckCircle2/XCircle, text, optional `<code>{hash}</code>`.
- All text is rendered as React text (no HTML injection).

### src/components/common/UI.tsx
| Export | Props / signature | Behaviour |
|---|---|---|
| `EthMark` | `{className?}` | Inline SVG Ethereum diamond, `aria-label="Ethereum"` |
| `CopyButton` | `{value}` | `navigator.clipboard.writeText(value)`; shows Check for 1800 ms; on failure stays/returns to Copy |
| `Badge` | `{children, tone="blue"}` | `<span class="badge {tone}">` |
| `Loading` | — | `role="status"` spinner + "Loading your workspace…" |
| `ErrorState` | `{error, retry?}` | `role="alert"` icon + message + optional "Retry" text button |
| `Empty` | `{children}` | `.empty-state` wrapper |
| `Modal` | `{title, children, onClose}` | Overlay (mousedown on backdrop closes); dialog `role="dialog" aria-modal aria-labelledby`; focuses itself on mount, Escape closes, Tab/Shift+Tab focus trap over enabled controls; restores previous focus on unmount; `closeRef` keeps latest `onClose` |
| `Section` | `{title, description?, children}` | `.card.settings-section` — unused |
| `Field` | `{label, children, hint?}` | `<label class="field">` |
| `downloadJson` | `(name, data)` | Blob download of pretty JSON; revokes URL after 1 s — unused |
| `shortAddress` | `(v) => v.slice(0,6)+"…"+v.slice(-4)` | No length guard (differs from execution `shortAddress`) |

### src/config/env.ts
- `ChainSetting {id, rpcUrl, name, symbol}`.
- `chainSettings()` (internal): splits `VITE_CHAIN_IDS` on `,`, keeps safe positive integers; for each id requires `VITE_RPC_URL_<id>` (else `console.warn` and skip); `name = VITE_CHAIN_NAME_<id> || "Chain <id>"`, `symbol = VITE_CHAIN_SYMBOL_<id> || "ETH"`.
- `apiUrl = (VITE_API_URL || "/api")` without trailing slash.
- `wsUrl()` (internal): `VITE_WS_URL` if set; else `new URL(apiUrl + "/ws", location.href)` with protocol switched to `wss:` (if page is https) or `ws:`.
- `appConfig = { apiUrl, executionApiUrl: apiUrl + "/execution", get wsUrl(), chains }` (`wsUrl` is a getter, evaluated per access).

### src/features/wallet/wagmi.ts
- `chains`: `appConfig.chains` mapped through `defineChain({id, name, nativeCurrency {name: symbol, symbol, decimals: 18}, rpcUrls.default.http [rpcUrl]})`.
- `wagmiConfig`: `undefined` when no chains; else `createConfig({chains, connectors: [injected()], transports: {id: http(rpcUrl)}})`. Comment: the app reads nothing from the chain itself; chains only let the wallet switch/add networks.

### src/hooks/useResource.ts
- `useResource<T>(loader: () => Promise<T>)` → `{data: T|null, setData, error: string, loading: boolean, reload}`.
- `reload` (memoised on `loader`): sets loading, clears error, `setData(await loader())`; on throw sets `error` to `e.message` or "Something went wrong."; always clears loading. Effect runs `reload` on mount and whenever `loader` identity changes (callers pass stable references: service methods or `useCallback`). No abort/cancellation.

### src/types/index.ts
- `Page = "Chat" | "Activity" | "Permissions" | "Phonebook"`.
- `Contact {id, name, address, ens, network, note}`.
- `BlockedContact {userId?, walletId?, blockedAddress, name?}`.
- `MessageContent` union: `text{text}`, `clarification{text, options[]}`, `tool{name, status}`, `warning{text}`, `result{success, text, hash?}`.
- `Message {id, role: "user"|"assistant", content: MessageContent[], timestamp}`.
- `Conversation {id, title, messages, messageCount?}`.
- `ApiRequestOptions {signal?, idempotencyKey?}`.

### src/services/apiClient.ts
- `ApiError extends Error` — fields `status`, `code?`, `reason?`; `name = "ApiError"`.
- `request<T>(path, method = "GET", body?, options = {})`:
  - Token: `sessionStore.load()?.token`.
  - Path normalisation: strips a leading `/api` or `api` segment, then prefixes `appConfig.apiUrl` (ensuring a leading `/`).
  - `fetch` with `credentials: "include"`, `signal`, headers `Accept: application/json`, `Authorization: Bearer <token>` (if any), `Content-Type: application/json` (if body), and for every non-GET `Idempotency-Key: options.idempotencyKey || crypto.randomUUID()`. Body is `JSON.stringify(body)`.
  - Non-2xx: tries JSON; message = `data.reason` (also stored as `reason`) else `data.message` else `Request failed (<status>)`; `code = data.code` if string; throws `ApiError`.
  - 204 → `undefined`; else `response.json()`.
  - Network failures propagate as the native `fetch` `TypeError`.

### src/services/phonebookService.ts
- `CoreContact {name, address}`; `fromCore(c)` → `Contact {id: name, name, address, ens: "", network: "Ethereum", note: ""}` (the contact's id is its name).
- `list()` → `GET /phonebook` → `{contacts}` → `Contact[]`.
- `create(c)` → `POST /phonebook/add {name: trim, address: trim}` → `{contact}`.
- `update(id, c)`: if trimmed name equals `id`: `PUT /phonebook/update {name, address}` → `{contact}`. If renamed: `POST /phonebook/add` with the new name, then `DELETE /phonebook/delete {name: id}` (two calls, not atomic); returns the added contact.
- `remove(id)` → `DELETE /phonebook/delete {name: id}` (204).
- `listBlocked()` → `GET /phonebook/blocked` → `{blocked}`.
- `block(addr, name?)` → `POST /phonebook/blocked {blockedAddress: trim, name: trim|undefined}` → `{blocked}`.
- `unblock(addr)` → `DELETE /phonebook/blocked {blockedAddress: trim}` (204).
- Exported as `phonebookService`.

### src/services/policyService.ts
- Types: `AssetLimit {chainId, asset ("native" | ERC-20 address), amount (base units string)}`; `WalletPolicy {version:"1", supportedOperations, allowedChains, maximumTransactionAmounts, maximumPromptAmounts?, maximumGasCosts[{chainId, amount}], dailySpendingLimits, monthlySpendingLimits?}`; `AcrossWalletLimits {version:"1", dailyTransLimitAcrossWallets, monthlyTransLimitAcrossWallets}`.
- `policyService.get()` → `GET /policy` → `.policy` (nullable). `policyService.acrossWallets()` → `GET /policy/across-wallets` → `.limits` (nullable).

### src/services/transactionsService.ts
- Types: `TransactionStep {stepIndex, txHash, status: submitted|confirmed|reverted|mismatch, blockNumber, reasonCode, createdAt, updatedAt}`; `TransactionRecord {ticketId, sessionId, status: TicketStatus, chainId, account{type,address}, stepCount, executedSteps, reasonCode, createdAt, updatedAt, expiresAt, steps}`. (Server also sends `requestId`, `intentHash`, step `nonce`; not declared, unused.)
- `transactionsService.list(limit = 50)` → `GET /chat/transactions?limit=<limit>` → `.transactions`.

### src/features/auth/session.ts
- `AuthSession {token, expiresAt (unix ms), address, chainId}`.
- `SignInError extends Error {code}`; message defaults to code.
- `SignInOptions {apiUrl, address, chainId, signMessage, origin?, fetch?, now?}`.
- `signIn(options)` (SIWE-only):
  1. `GET {apiUrl}/auth/nonce` → `{nonce, domain, chainIds}`; non-OK → `SignInError("http_<status>", "Could not start sign-in")`.
  2. If `chainIds` lacks `chainId` → `SignInError("CHAIN_NOT_ALLOWED", "Switch your wallet to one of: …")` before the wallet is asked.
  3. `createSiweMessage({domain, address, uri: origin ?? location.origin, version "1", chainId, nonce, issuedAt: now?.() ?? new Date(), statement: "Sign in to review and send your transactions. This does not send anything or cost gas."})`; `signMessage(message)`.
  4. `POST {apiUrl}/auth/login` body `{message, signature, accountType: "eoa"}`; non-OK or non-string `token` → `SignInError(body.code ?? "http_<status>", "Sign-in was refused")`.
  5. Returns `{token, expiresAt: Number, address: String, chainId: Number}`.
- `sessionFits(session, address, now = Date.now())`: both defined, addresses equal case-insensitively, and `expiresAt > now + 5000`.
- `sessionStore` (key `"wallet-agent.session"` in **sessionStorage**): `load()` parses and returns the session only if `token` is a string and `expiresAt > Date.now()` (errors → undefined); `save(session)` (errors ignored: memory only via caller state); `clear()`.

### src/features/auth/useAuthSession.ts
- `AuthSessionState {session, signingIn, error, signIn(), signOut()}`.
- `useAuthSession()`: `useConnection()` → `address, chainId`; `useSignMessage()`; `stored` initialised from `sessionStore.load()`.
  - `signIn` (`run`): no address/chain → error "Connect your wallet first."; else calls `session.signIn({apiUrl, address, chainId, signMessage: m => signMessageAsync({message: m})})`, saves to `sessionStore` and state. Errors: `SignInError` → its message; `name === "UserRejectedRequestError"` → "You declined the sign-in request in your wallet."; other → "Sign-in failed. Is the API running?".
  - `signOut`: clears store and state (no server call).
  - Returns `session` only if `sessionFits(stored, address)`.

### src/features/auth/RequireSession.tsx
- `RequireSession({page, children})`: if `sessionStore.load()` is falsy renders a heading with `page`, and an `Empty` box "Sign in first: connect your wallet and sign in on the Chat page." with a "Go to Chat" button (`setPage("Chat")`); else renders children. Checks only presence/expiry of a stored token, not that it matches the connected wallet; not reactive to later storage changes (re-evaluated on render).

### src/features/chat/accountSignIn.ts
- `AccountSignInOptions {apiUrl, username, password, createAccount, address, chainId, signMessage, origin?, fetch?, now?}`.
- `MESSAGES` code → text: `USERNAME_TAKEN`, `CREDENTIALS_INVALID`, `TOKEN_INVALID`, `ACCOUNT_LOCKED`, `WALLET_TAKEN`, `CHAIN_NOT_ALLOWED`, `SIGNATURE_INVALID`, `NONCE_INVALID`, `VALIDATION_FAILED` ("Check the username (3–32 letters, digits, _ . -) and password (at least 8 characters).").
- `post(path, body)` (inner): POST JSON; non-OK → `SignInError(code ?? "http_<status>", MESSAGES[code] ?? data.message ?? "Sign-in failed")`.
- `signInWithAccount(options)`:
  1. `createAccount` → `POST /auth/signup {username: trim, password}`.
  2. `POST /auth/login {username, password}` → requires string `loginToken` else `SignInError("LOGIN_FAILED")`.
  3. `GET /auth/nonce`; non-OK → `SignInError("http_<status>", "Could not start the wallet step")`; chain not in `chainIds` → `CHAIN_NOT_ALLOWED` ("Switch your wallet to one of these networks: …") without signing.
  4. SIWE message (statement "Sign in to your wallet assistant. This does not send anything or cost gas."), `signMessage`.
  5. `POST /auth/siwe {loginToken, message, signature, accountType: "eoa"}` → requires string `token` else `SignInError("SIGN_IN_FAILED")`.
  6. Returns `AuthSession` (same shape/store as `session.ts`).

### src/features/chat/chatSocket.ts
- `ServerMessage = {type, replyTo?} & Record<string, unknown>`.
- `ChatRequestError extends Error {code}`.
- `ChatSocketOptions {url, getToken, onAuthLost?, createSocket?}`.
- Constants: `OPEN = 1`; `AUTH_CLOSE_CODES = {4401, 4410}`; `AUTH_ERROR_CODES = {NOT_AUTHENTICATED, TOKEN_INVALID, TOKEN_EXPIRED, ACTOR_NOT_ALLOWED}`.
- `class ChatSocket`:
  - `request(type, payload, {isFinal?, onMessage?})`: awaits `#open()`; if socket not OPEN → `ChatRequestError("DISCONNECTED")`; id `chat<N>`; sends `{id, type, payload}`; resolves with the first reply for which `isFinal` is true (default: first reply). `onMessage` sees every reply including the final.
  - `close()`: closes with 1000 "client closed"; fails all pending with `DISCONNECTED`.
  - `#open()`: cached `#ready` promise. No token → `onAuthLost("NOT_AUTHENTICATED")` and reject. Creates socket; on open sends `{id: "auth", type: "auth", payload: {token}}`. Before auth: `auth.ok` resolves; `error` rejects with its code. After auth: `#route`. `onerror` ignored (close follows). `onclose`: clears socket; code 4401/4410 → `onAuthLost("TOKEN_INVALID" | "SESSION_ENDED")` and error "Your session ended. Sign in again."; otherwise "Lost the connection to the server" (`DISCONNECTED`); rejects open and all pending. A failed open is un-cached so the next request reconnects. **No background reconnect.**
  - `#route(message)`: `error` with an auth code → `onAuthLost(code)`; routes by `replyTo`; `error` rejects the pending; otherwise `onMessage` then resolve if final.
- `parse(data)` (internal): JSON object with string `type`, else undefined.

### src/features/chat/backend.ts
- `ChatBackend {list(), create(), history?(id), send(id, text, {signal, idempotencyKey, onProgress?})}`.
- `NEW_TITLE = "New conversation"`; `FINAL = {chat.answer, chat.question, chat.blocked, chat.error}`.
- `progressLabel(event)` — maps `chat.status.event.type`: `firewall` "Checking your message"; `planning` "Planning"; `planned` "Planned N step(s)" or "Writing the answer" when 0; `step` "Step i+1 of total[ failed| done]" (no suffix when `started`); `answering` "Writing the answer"; `resumed` "Continuing with your answer"; `previous_question_expired` "Previous question expired; starting fresh"; else `undefined`. Only fixed strings + numbers (no server text).
- `message(role, content, at)` (internal): new `Message` with `crypto.randomUUID()` id and ISO timestamp.
- `replyContent(final, warning)` (internal): prepends `{kind:"warning", text: warning}` if a `chat.warning` arrived; text = `final.text ?? final.message`. `chat.answer` → `text` (or `warning` if `status === "failed"`); `chat.question` → `clarification` with `options: []`; `chat.blocked` → `warning`; else (`chat.error`) throws `ChatRequestError(code ?? "CHAT_ERROR", text || "The assistant could not answer")`.
- `createLiveChatBackend(socket)`:
  - `list()` → `chat.list {limit: 50}` → `reply.chats[] {chatSessionId, title|null, messageCount}` → conversations with empty `messages`, `title ?? NEW_TITLE`.
  - `create()` → `chat.create {}` → `{id: reply.chatSessionId, title: NEW_TITLE, messages: [], messageCount: 0}`.
  - `history(id)` → `chat.history {chatSessionId, limit: 50}` → `messages[] {role, content, createdAt}` → text-only `Message`s.
  - `send(id, text, {signal, onProgress})`: builds the user message locally; on `signal` abort sends `chat.cancel {chatSessionId}` (errors swallowed); `chat.send {chatSessionId, text}` with `isFinal = FINAL.has(type)`; `chat.status` → `onProgress(progressLabel(event))`; `chat.warning` → remembers `message`. Returns `[userMessage, assistantMessage]`. `idempotencyKey` is accepted but not sent.

### src/features/chat/LiveChat.tsx
- `LiveChat()`: no `wagmiConfig` → `Gate "Chat is not configured"` with env instructions; else `LiveChatWithWallet`.
- `LiveChatWithWallet()` (internal): wagmi `useConnection` (`address, chainId, isConnected`), `useConnectors`, `useConnect`, `useSignMessage`. `stored` from `sessionStore.load()`; `session = sessionFits(stored, address) ? stored : undefined`.
  - `signOut`: clears store/state (no server call).
  - `socket = useMemo(new ChatSocket({url: appConfig.wsUrl, getToken: () => token, onAuthLost: signOut}))` keyed on `token`; effect closes it on change/unmount. `backend = createLiveChatBackend(socket)`.
  - Not connected → `Gate "Connect your wallet"` with one "Connect {connector.name}" button per connector (`connect.mutate({connector})`, disabled while pending).
  - No session → `SignInForm` whose `onSignIn` throws `SignInError("NO_CHAIN")` if no chain, else `signInWithAccount(...)`, saves to `sessionStore` and state.
  - Signed in → `ChatView key={session.token} backend={backend} account={sign-out icon button titled "Signed in as <address>. Sign out"}`.
- `SignInForm({address, onSignIn})` (internal): state `username, password, createAccount, working, error`. Submit calls `onSignIn`; errors mapped like `useAuthSession` ("You declined the signature in your wallet." / "Sign-in failed. Is the API running?"). Renders username, password (`autocomplete` new/current-password), error notice, submit ("Waiting for your wallet…" / "Create account and sign in" / "Sign in", disabled when working or fields empty), toggle "Create an account" / "I already have an account".
- `Gate({title, children})` (internal): `.page-content > .execution-view > .panel.card` with `<h1>`.

### src/pages/ChatPage.tsx
- `ChatPage()` → `<LiveChat/>`.
- `ChatView({backend, account?})`:
  - State: `conversations`, `current` (id), `input`, `loading` (true), `busy`, `error`, `failed` (text of failed send for retry), `history` (modal open), `progress`, `loaded: Set<id>`. Refs: `end` (scroll anchor), `initialScroll`, `controller` (AbortController), `inFlight`, `composer` (textarea), `requestKey` (UUID).
  - `load()`: `backend.list()`; if empty, `[await backend.create()]`; selects first. Errors → `error`.
  - Effects: `[backend]` → `load()`, cleanup aborts in-flight send. `[backend, current, loaded]` → if `backend.history` and `current` not loaded, fetch history, replace messages, mark loaded (cancel-guarded; errors → `error`). `[conversation]` → smooth scroll to end (skipped on first render). `[recipient]` → prefill input `Send 0.1 ETH to <recipient>`, clear `recipient`, focus composer.
  - `newChat()`: guarded by `busy`; `backend.create()`, mark loaded, prepend, select, clear input/failed.
  - `send(text = input, retry = false)`: ignores empty / in-flight / no current; new `requestKey` unless retry; clears input/progress; new AbortController; `backend.send(current, text.trim(), {signal, idempotencyKey, onProgress: setProgress})`; appends returned messages; if title is "New conversation" sets it to `text.slice(0, 32)`; clears `messageCount`. Errors (except `AbortError`) → `error` + `failed = text`.
  - Renders: header "Wallet assistant", `account` slot, history icon button, "New chat" button; scroll area with `Loading` | `ErrorState` (no conversation; retry `load`) | messages (avatar `EthMark` or `User`, one `StructuredMessage` per part, `onReply` → `send(option)`), a "thinking" bubble showing `progress || "Preparing your response"` while busy, an `ErrorState` whose retry resends `failed` (same idempotency key) or reloads; composer form: "+" button toggles input between `""` and `"Show my balance"`, textarea (Enter sends unless Shift or IME composing; disabled while loading), Stop button (aborts controller → `chat.cancel`) while in flight, else Send button; caption "You approve every transaction" + "Latest message" scroll button; history `Modal` listing conversations (`messageCount ?? messages.length` messages) and "New conversation".

### src/pages/ActivityPage.tsx
- `TONE` status → badge tone (succeeded green; failed/rejected red; expired/awaiting_approval amber; executing/approved blue).
- `ActivityPage()` → `RequireSession page="Activity"` → `Activity`.
- `Activity()` (internal): `useResource(transactionsService.list)` (→ `GET /chat/transactions?limit=50`); `status` filter state (`"all"`). Loading → `Loading`; error → `ErrorState` with retry. Heading + Refresh button; a `<select>` built from distinct statuses in the data (labels via `statusText`); empty → "No transactions yet. Ask the assistant in Chat to send something."; else card of `TransactionRow`s.
- `TransactionRow({t})` (internal): `<a href="?ticket=<id>">` (full navigation; App then opens the ticket screen) showing `executed/stepCount transaction(s) · chain N`, local created time, `from shortAddress`, optional `reasonText(reasonCode)`, status badge, arrow icon.

### src/pages/PermissionsPage.tsx
- `PermissionsPage()` → `RequireSession page="Permissions"` → `Permissions`.
- `Permissions()` (internal): `load` (`useCallback`) = `Promise.all([policyService.get(), policyService.acrossWallets()])`; `useResource(load)`. Loading/error handling as Activity. Heading with Refresh; `PolicyView` or `Empty "No policy saved for this wallet yet."`; `AcrossWalletsView` if limits exist. Read-only (no PUT calls).
- `PolicyView({policy})`: rows Allowed operations, Allowed chains (joined or "none"), Per transaction, Per request (if present), Per day, Per month (if present), Max gas cost (gas limits mapped to `asset: "native"`).
- `AcrossWalletsView({limits})`: Per day, Per month.
- `Limits({label, limits})` → `Row` with "no limit set" or `formatLimit` joined by " · ". `Row({label, value})` → `.wallet-field`.
- `formatLimit(limit)`: native → `<ether> ETH`; token → `<amount> units of <shortAddress>`; suffix ` (chain N)`. `ether(wei)`: `formatEther(BigInt(wei))`, falls back to `<wei> wei` on parse error.

### src/pages/PhonebookPage.tsx
- Constants: `blank` contact form (`network: "Ethereum Mainnet"`), `blankBlock {address, name}`.
- `PhonebookPage()` → `RequireSession page="Phonebook"` → `Phonebook`.
- `Phonebook()` (internal):
  - `useApp()` → `setPage, setRecipient, notify`; `useResource(phonebookService.list)` → contacts.
  - State: `tab` ("contacts"|"blocked"), `blockedList`, `blockedLoading`, `query`, `edit`, `form`, `show` (add/edit modal), `showBlockModal`, `blockForm`, `detail`, `remove`, `confirmBlock`, `busy`, `formError`.
  - `loadBlocked()` (on mount): `phonebookService.listBlocked()`; errors only `console.warn`.
  - `blockedAddresses`: lowercase set. Filters: contacts by name/address/ens/note; blocked by name/address (case-insensitive `query`).
  - `save()`: validates `^0x[a-fA-F0-9]{40}$` (else form error); `update(edit.id, form)` or `create(form)`; merges into list (`old.id === c.id` replace, or append); closes modal; toast "Contact saved". Errors → `formError`.
  - `handleBlock(address, name?)`: same regex ("Enter a valid 0x Ethereum address."); `block()`, reload blocked, close modals, toast "Contact added to blocked list".
  - `handleUnblock(address)`: `unblock()`, reload blocked, toast "Contact removed from blocked list"; errors → toast with message.
  - Delete (in modal): `remove(remove.id)`, filter local list, toast "Contact deleted"; errors → `formError`.
  - Render guards: `Loading` only when both contacts and blocked are loading; contacts `error` → `ErrorState` with retry.
  - UI: heading + "Add contact" / "Block address" (per tab); tab buttons with counts; search box with result count; contacts list (avatar initial, name, "Blocked" badge, ENS or short address, note; actions Copy, Edit, Block/Unblock, Delete, "Send" — disabled when blocked — which sets `recipient` and switches to Chat); blocked list (shield avatar, name or "Blocked Address", full address, Copy, Unblock). Modals: Add/Edit contact (name `maxLength 60`, address), Block address (address, optional label), Confirm block contact, Contact detail (address, Allowed/Blocked badge, "Send to …" or "Unblock …"), Delete confirmation.

### src/features/execution/types.ts
- `Hex = \`0x${string}\``.
- `TicketStatus = awaiting_approval | approved | executing | succeeded | failed | rejected | expired`; `FINAL_STATUSES = {succeeded, failed, rejected, expired}`.
- `TransactionRequest {stepIndex, chainId, from, to, value, data, gas?, nonce?, maxFeePerGas?, maxPriorityFeePerGas?}` (decimal strings).
- `TokenChange {token, symbol|null, decimals|null, change (signed string)}`.
- `SimulationSummary {simulation {chainId, blockNumber, steps, allSucceeded, failedStep, balanceChangesExplained, notices[]}, steps[{step, kind, status, reasonCode, gasUsed, gasCost, maxGasCost, nativeChange, tokenChanges}], total {nativeChange, gasCost, maxGasCost, tokenChanges}}`.
- `DroppedStep {stepIndex, kind, reasonCode, to?, value?, data?, simulated? {status, gasUsed, gasCost}|null}`; `StepPlan {originalStepCount, keptSteps[], droppedSteps[]}`.
- `Ticket {id, requestId, status, intentHash, chainId, account{type,address}, transactionRequests, stepCount, executedSteps, reasonCode, simulation|null, plan|null, expiresAt, createdAt, updatedAt}`.
- `StepStatus`; `StepRecord {stepIndex, txHash, status, blockNumber, nonce, reasonCode}`.
- `TicketUpdate {ticket, steps, notice? {stepIndex, code: "tx_not_for_ticket", txHash}}`.
- `ApiResult = {ok: true, ticket, steps} | {ok: false, code, retryable, ticket?}`.

### src/features/execution/api.ts
- `ExecutionApiOptions {baseUrl, headers?(), fetch?}`.
- `ExecutionApiNetworkError` — thrown when `fetch` itself rejects (`cause` kept).
- `createExecutionApi(options)` → `ExecutionApi`:
  - `call(method, url, body?)`: `credentials: "include"`, `accept: application/json`, configured headers, `content-type: application/json` when body. Parses JSON; an object containing `ok` is returned as `ApiResult` (including non-2xx refusals); otherwise `{ok: false, code: response.ok ? "invalid_response" : "http_<status>", retryable: status >= 500}`.
  - `getTicket(id)` → `GET {base}/tickets/{encodeURIComponent(id)}` (unused in app).
  - `approve(id, intentHash)` → `POST …/approve {intentHash}`.
  - `submitStep(id, n, txHash)` → `POST …/steps/{n} {txHash}` (server answers 202).
  - `reject(id, reasonCode?)` → `POST …/reject {reasonCode}` or `{}`.
  - `headers()` returns the configured headers.

### src/features/execution/events.ts
- `refusalStatus(code)`: `TICKET_NOT_FOUND` 404, `TICKET_EXPIRED` 410, `TOO_MANY_SUBSCRIPTIONS` 429, `NOT_AUTHENTICATED`/`TOKEN_INVALID`/`TOKEN_EXPIRED`/`SESSION_ENDED` 401, else 400.
- `openTicketStream({client, ticketId, onUpdate, onConnection?, onRefused?})`: registers `client.onConnection` (if given) and `client.subscribeTicket(ticketId, {onUpdate, onError: code => onRefused(refusalStatus(code))})`; returns `{close()}` that unsubscribes both.

### src/features/execution/useTicket.ts
- `useTicket(client, ticketId)` → `{update, connected, refused, waitFor}`.
- Effect `[client, ticketId]`: resets state; opens a ticket stream; each update stored in state and `latest` ref and resolves matching `waiters`; `onConnection` → `connected`; `onRefused` → `refused` status. Cleanup closes the stream.
- `waitFor(predicate)`: resolves immediately if `latest` matches, else adds a waiter (never rejects; no timeout).

### src/features/execution/runner.ts
- `WalletPort {account(), chainId(), switchChain(id), sendTransaction(params) → Hex}`.
- `PendingHashStore {get, set, remove}`; `pendingKey(ticketId, n) = "execution:<ticketId>:step:<n>"`.
- `RunnerDependencies {api, wallet, pending, waitFor, onProgress?, reportAttempts? (5), sleep?}`.
- `RunnerProgress` phases: `approving`, `switching_chain {stepIndex, chainId}`, `waiting_for_wallet {stepIndex}`, `reporting {stepIndex, txHash}`, `confirming {stepIndex, txHash}`.
- `RunnerOutcome`: `succeeded {ticket}`, `failed {ticket}`, `rejected_in_wallet {ticket?}`, `refused {code, ticket?}`, `wrong_account {expected}`, `wallet_error {stepIndex, error}`, `report_failed {stepIndex, txHash}`, `not_for_ticket {stepIndex}`.
- `runTicket(start, deps)`:
  1. Connected account ≠ `ticket.account.address` (case-insensitive) → `wrong_account` (nothing sent).
  2. `awaiting_approval` → `api.approve(id, intentHash)`; refusal → `refused {code}`; else continue with the returned state.
  3. Loop: `succeeded`/`failed` → outcome; other final status → `refused {code: status}`. Next step `n = executedSteps + 1`; missing request → `refused invalid_state`.
     - A recorded `submitted` step for `n` → reuse its hash, drop the kept hash (never resend).
     - Else a kept hash in `pending` → report it (never resend).
     - Else: if wallet chain ≠ request chain → `switchChain` (user rejection → `rejectInWallet`; other → `wallet_error`); `sendTransaction(toSendParameters(request))` (same error split); `pending.set(key, hash)` immediately.
     - Report via `report()`; `"unreachable"` → `report_failed` (hash kept); refusal → `refused` (kept hash removed unless code `step_already_submitted`); success → remove kept hash.
     - `confirming`: `waitFor(u => u.ticket.executedSteps >= n || final(u.ticket.status) || aboutThis(u))`, where `aboutThis` = notice for this `stepIndex` and this exact `txHash`. If it was the notice and the step is not executed → `not_for_ticket`.
- `report(deps, id, n, hash)` (internal): up to `reportAttempts` tries; returns any OK or non-retryable result; retries on `retryable` results and `ExecutionApiNetworkError` (other exceptions rethrown); sleeps `min(8000, 500·2^(attempt-1))` between tries; then `"unreachable"`.
- `rejectInWallet(api, id)` (internal): `api.reject(id, "wallet_rejected")`; returns `rejected_in_wallet` (+ticket if OK); swallows errors.
- `isUserRejection(error)`: walks up to 8 levels of `.cause` for `name === "UserRejectedRequestError"` or `code === 4001`.

### src/features/execution/transaction.ts
- `SendParameters {account, chainId, to, value: bigint, data, gas?, nonce?: number, maxFeePerGas?, maxPriorityFeePerGas?}`.
- `toSendParameters(request)`: checksums `from`/`to` with `getAddress`, `BigInt` for value/gas/fees, `Number` for nonce; optional fields only when present (wallet fills the rest).
- `RequestDescription` = `native_transfer {to, amount}` | `token_transfer {token, to, amount, symbol}` | `contract_call {to, amount, selector}`.
- `describeRequest(request, simulation)`: `data === "0x"` → native transfer (`formatUnits(value, 18) ETH`); ERC-20 `transfer` with zero value → token transfer, decimals/symbol from the simulation's token changes (else `"<n> units"`); otherwise contract call with 4-byte selector.
- `tokenInfo(simulation, token)` (internal): first matching `TokenChange` across totals and steps (`isAddressEqual`).
- `formatSignedEth(wei)` → `"+/-<eth> ETH"`; `formatTokenChange(change)` → signed amount with decimals (or units) and symbol (or short address); `shortAddress(addr)` → `0x1234…abcd` only if longer than 12 chars.

### src/features/execution/labels.ts
- `NOTICES` (simulation notice codes, 14 entries e.g. `state_not_restored`, `balance_changes_unexplained`, `recipient_is_contract`, `symbol_hidden`), `REASONS` (simulation failure, mismatch, user and API refusal codes, e.g. `not_enough_eth`, `tx_mismatch_to`, `wallet_rejected`, `ticket_expired`, `intent_hash_mismatch`, `step_pending`, `unauthenticated`), `STATUSES` (status → label: Waiting for your approval, Approved ready to send, Sending, Done, Failed, Declined, Expired).
- `noticeText`, `reasonText`, `statusText`: lookup, unknown codes shown verbatim.

### src/features/execution/ExecutionView.tsx
- `ticketIdFromUrl()`: trimmed `?ticket=` value or `""`.
- `ExecutionView({onClose?})`: no `wagmiConfig` → warning notice; else `SignedInExecution`.
- `SignedInExecution({onClose?})` (internal): `useConnection`, `useConnectors`, `useConnect`, `useAuthSession()`; `ticketId` (from URL) and `draft` state.
  - `api = createExecutionApi({baseUrl: appConfig.executionApiUrl, headers: () => token ? {authorization: "Bearer <token>"} : {}})` (memo on token).
  - `client = new RealtimeClient({url: appConfig.wsUrl, getToken: () => token, onAuthLost: auth.signOut})` (memo on token); effect closes on change/unmount.
  - Optional "← Back" button (`onClose`).
  - Not connected → "Connect your wallet" with connector buttons. No session → "Sign in with your wallet" (SIWE-only `auth.signIn()`; shows `auth.error`). Else: `ticketId` → `ExecutionPanel key="<ticketId>:<token>"`; no id → form "Ticket id" which `replaceState`s `?ticket=<id>` and sets it.

### src/features/execution/ExecutionPanel.tsx
- `pendingStore: PendingHashStore` (module singleton): localStorage with an in-memory `Map` fallback; all storage errors swallowed. Keys `execution:<ticketId>:step:<n>`.
- `ExecutionPanel({api, client, ticketId})`:
  - Hooks: `useTicket(client, ticketId)`, wagmi `useConnection`, `useConnectors`, `useConnect`, `useSwitchChain`, `useSendTransaction`; state `busy`, `progress`, `outcome`; `now = useNow(1000)`.
  - `wallet: WalletPort` from wagmi (`switchChain.mutateAsync({chainId})`, `send.mutateAsync(params)`).
  - Early returns: `refused === 401` → "Please sign in to review this request."; any other refusal → `reasonText("ticket_not_found")`; no update yet → "Loading request…".
  - Derived: `final`, `pendingStep` (any step `submitted`), `rightAccount`, `expiresIn` (only while `awaiting_approval`), `dropped` (`plan.droppedSteps`), `originalCount`, `proposalSteps` (proposal order: kept requests via `plan.keptSteps`, removed ones from `droppedSteps`), `sendLabel` ("Continue sending" / "Send the N passing step(s)" / "Approve and send"), `cancelLabel` ("Cancel the rest" once anything sent / "Cancel all" / "Decline").
  - `run(start)`: `runTicket(start, {api, wallet, pending: pendingStore, waitFor, onProgress: setProgress})` → `outcome`; `finally` clears busy/progress (no `catch`).
  - `reject()`: `api.reject(ticket.id, "user_rejected")` → outcome `refused user_rejected` (+ticket) or `refused <code>`; `finally` clears busy (no `catch`).
  - Renders: header "Review transaction" + status badge + live indicator ("live" / "reconnecting…"); expiry countdown ("Approve within Xm Ys." / "This request has expired.", warn under 60 s); Wallet card (required sender + chain; connected account OK/warn, or connector buttons / "No browser wallet found."); simulation card (ETH change incl. gas, token totals, gas ~cost and max, block, unexplained-balance warning, notices list); dropped-steps notice; step list (kept: `StepTitle`, "✓ Simulated: …", `StepState`; removed: struck-through title, "✗ Would fail: <reason>", "Removed — will not be sent."); `reasonCode` notice; `update.notice` notice; progress notice; `OutcomeNotice`; action row (when not final): primary send button (disabled when busy, wrong account, or expired) and cancel button (disabled when busy or a step is pending); "Technical details" (`requestId`, ticket id, `intentHash`).
- Internal components: `StepTitle({request, simulation})` (from `describeRequest`); `StepState({record, done})` (no record → "Confirmed"/"Not sent yet"; submitted/confirmed (block)/reverted/mismatch + short hash); `TotalRow`; `Notice({children, tone?})`; `OutcomeNotice({outcome})` (one message per outcome; `report_failed` tells the user to press "Continue sending"; it will not be sent twice).
- Helpers: `progressText(progress)`, `formatDuration(ms)`, `useNow(intervalMs)` (re-renders every second).

### src/features/execution/execution.css
Scoped design tokens (`--bg`, `--surface`, `--text`, `--muted`, `--border`, `--accent`, `--ok`, `--warn`) and rules under `.execution-view` (max-width 720 px): panel, card, grid `dl`, steps list, notices, buttons (`.primary`), inputs, badges per status, `.live.on` dot, `.removed-step` strikethrough. Also used by `LiveChat`'s `Gate`.

### src/features/realtime/socket.ts
- `SocketLike` (subset of browser `WebSocket`: `readyState`, `send`, `close`, `onopen/onmessage/onclose/onerror`).
- `TicketSubscriber {onUpdate(update), onError(code)}`.
- `RealtimeClientOptions {url, getToken, onAuthLost?, createSocket?, retryMs? (1000), maxRetryMs? (10000)}`.
- `class RealtimeClient`:
  - State: `#tickets: Map<ticketId, {subscribers, final}>`, `#pending: Map<msgId, ticketId>`, connection listeners, `#socket`, `#authed`, `#nextId`, `#retryMs`, `#retryTimer`, `#stopped`.
  - `connected` getter = authed.
  - `subscribeTicket(id, sub)`: clears `#stopped`; adds entry/subscriber; if already authed and first subscriber → sends `ticket.subscribe`; `#ensureOpen()`; returns unsubscribe fn.
  - `onConnection(listener)`: adds and immediately calls with current state.
  - `close()`: stops, clears timer/tickets/pending, closes 1000 "client closed", authed=false.
  - `#unsubscribe`: removes subscriber; when none left deletes entry and (if authed and not final) sends `ticket.unsubscribe`; when no tickets remain, stops and closes 1000 "idle".
  - `#ensureOpen()`: no-op if a socket or retry timer exists; no token → `onAuthLost("NOT_AUTHENTICATED")`; creates socket; `onopen` sends `auth {token}`.
  - `#onMessage`: `auth.ok` → reset backoff, authed=true, (re)subscribe every non-final ticket. `ticket.update` → clear pending by `replyTo`, mark final if status in `FINAL_STATUSES`, fan out to subscribers. `error` → auth codes call `onAuthLost(code)` and return; otherwise routes by `replyTo` to the pending ticket, deletes the entry and calls `onError(code)` on its subscribers. Others ignored (incl. `ticket.unsubscribed`).
  - `#onClose(socket, code)`: ignores stale sockets; clears pending, authed=false; 4401/4410 → `onAuthLost("TOKEN_INVALID"|"SESSION_ENDED")`, no reconnect; if stopped or nothing followed → no reconnect; else schedules `#ensureOpen` after `retryMs`, doubling up to `maxRetryMs`.
  - `#send(type, payload)`: only when OPEN; id `c<N>`; returns id.

### src/styles/index.css (skimmed)
2815 lines. Structure: `@import "tailwindcss"`; `@theme` (font); `:root` palette (`--navy`, `--muted`, `--line`, `--blue`, `--card` gradient); base resets; then component blocks: app shell & sidebar (`.app-shell`, `.sidebar`, `.nav-item`, `.brand`), chat (`.chat-page`, `.chat-header`, `.message-row`, `.message-bubble`, `.composer`, `.thinking`, `.suggestions`, `.tool-status`), cards/badges/buttons (`.card`, `.badge`, `.primary`, `.danger-button`, `.text-button`, `.icon-button`), wallet sidebar/overview blocks, pages (`.page-heading`, `.filter-bar`, `.activity-row`, `.search-box`, `.contacts-list`, `.contact-row`), legacy blocks for removed pages (`.settings-section`, `.exposure-grid`, `.scenario-card`, `.privacy-event`, `.rpc-form`, …), states (`.loading`, `.error-state`, `.empty-state`), modal, toast, `.skip-link`, mobile top bar; keyframes `spin`, `pulse`, `fade-in`, `modal-in`; responsive `@media` at ≥1500 px, ≤1230 px, ≤1050 px, ≤760 px; `prefers-reduced-motion`.

## 5. Protocols & data formats

### 5.1 REST calls made by the frontend

All paths are relative to `VITE_API_URL` (default `/api`, stripped by the dev proxy). `apiClient` calls send `Authorization: Bearer <token>`, `Accept: application/json`, and on non-GET an `Idempotency-Key`. Sign-in calls use raw `fetch` without a token.

| # | Method & path | Body | Expected response | Caller | Server match |
|---|---|---|---|---|---|
| 1 | `POST /auth/signup` | `{username, password}` | 201 (body ignored) | `signInWithAccount` | ✓ `SignupBody` |
| 2 | `POST /auth/login` | `{username, password}` | `{userId, loginToken}` | `signInWithAccount` | ✓ `LoginBody` |
| 3 | `GET /auth/nonce` | — | `{nonce, domain, chainIds}` | both sign-ins | ✓ |
| 4 | `POST /auth/siwe` | `{loginToken, message, signature, accountType:"eoa"}` | `{token, expiresAt, address, chainId, …}` | `signInWithAccount` | ✓ `WalletLoginBody` |
| 5 | `POST /auth/login` | `{message, signature, accountType:"eoa"}` | `{token, expiresAt, address, chainId}` | `session.signIn` (ticket screen) | ✗ server `LoginBody` is strict `{username, password}` (see §9) |
| 6 | `GET /chat/transactions?limit=50` | — | `{transactions: TransactionRecord[]}` | Activity | ✓ (limit 1..200) |
| 7 | `GET /policy` | — | `{policy: WalletPolicy \| null}` | Permissions | ✓ (route mounted only when core has a policy service) |
| 8 | `GET /policy/across-wallets` | — | `{limits: AcrossWalletLimits \| null}` | Permissions | ✓ |
| 9 | `GET /phonebook` | — | `{contacts: {name, address, createdAt, updatedAt}[]}` | Phonebook | ✓ |
| 10 | `POST /phonebook/add` | `{name, address}` | 201 `{contact}` | create / rename | ✓ (409 if name exists) |
| 11 | `PUT /phonebook/update` | `{name, address}` | `{contact}` | edit (same name) | ✓ |
| 12 | `DELETE /phonebook/delete` | `{name}` | 204 | delete / rename | ✓ |
| 13 | `GET /phonebook/blocked` | — | `{blocked: {userId, walletId, blockedAddress, name}[]}` | Phonebook | ✓ |
| 14 | `POST /phonebook/blocked` | `{blockedAddress, name?}` | 201 `{blocked}` | block | ✓ |
| 15 | `DELETE /phonebook/blocked` | `{blockedAddress}` | 204 | unblock | ✓ |
| 16 | `POST /execution/tickets/:id/approve` | `{intentHash}` | `ApiResult` (200 / 4xx `{ok:false, code, retryable, ticket?}`) | runner | ✓ |
| 17 | `POST /execution/tickets/:id/steps/:n` | `{txHash}` | `ApiResult` (202) | runner `report` | ✓ (server route allows `n` 1–99) |
| 18 | `POST /execution/tickets/:id/reject` | `{reasonCode?}` (`user_rejected` / `wallet_rejected`) | `ApiResult` | panel / runner | ✓ |
| — | `GET /execution/tickets/:id` | — | `ApiResult` | `api.getTicket` (never called) | ✓ |

Core routes not used by the frontend: `GET /auth/me`, `POST /auth/logout`, `POST /chat/uploads`, `/chat/runs/*`, `DELETE /chat/sessions/:id`, `/health/*`, `PUT /policy`, `PUT /policy/across-wallets`.

### 5.2 WebSocket messages

Envelope client → server: `{id, type, payload}` (server `ClientEnvelope`: strict, `id` 1–64 chars). URL: `appConfig.wsUrl` (default `ws(s)://<origin>/api/ws` → core `/ws`).

| Direction | Type | Payload / fields | Client | Notes |
|---|---|---|---|---|
| → | `auth` | `{token}` | both (`id: "auth"` in ChatSocket, `c<N>` in RealtimeClient) | first message per connection |
| ← | `auth.ok` | `replyTo, expiresAt, address, chainId` | both | extra fields ignored |
| → | `chat.list` | `{limit: 50}` | ChatSocket | server max 100 |
| ← | `chat.list.result` | `chats[{chatSessionId, title, messageCount, createdAt, updatedAt}]` | | resolved as first reply |
| → | `chat.create` | `{}` | | |
| ← | `chat.created` | `chatSessionId` | | |
| → | `chat.history` | `{chatSessionId, limit: 50}` | | server max 50 |
| ← | `chat.history.result` | `chatSessionId, messages[{role, content, createdAt}]` | | |
| → | `chat.send` | `{chatSessionId, text}` | | |
| ← | `chat.accepted` | `turnId` | | passed to `onMessage`, ignored |
| ← | `chat.status` | `turnId, event{type,…}` | | → progress label |
| ← | `chat.warning` | `turnId, code: INPUT_SUSPICIOUS, message` | | → warning part before reply |
| ← | `chat.answer` / `chat.question` / `chat.blocked` / `chat.error` | `text` (answer/question; answer has `status`), `message` + `reasonCode` (blocked), `code` + `message` (error) | | final; `chat.error` → thrown |
| → | `chat.cancel` | `{chatSessionId}` | on Stop | |
| ← | `chat.cancelled` | `cancelled: turn\|question\|nothing, text?` | | resolves the cancel request; result ignored |
| → | `ticket.subscribe` | `{ticketId}` | RealtimeClient | |
| ← | `ticket.update` | `replyTo?, ticketId, update: TicketUpdate` | | first answers subscribe, then pushes |
| → | `ticket.unsubscribe` | `{ticketId}` | | on last subscriber leaving (if not final) |
| ← | `ticket.unsubscribed` | `replyTo, ticketId` | | ignored |
| ← | `error` | `replyTo?, code, message, issues?` | both | auth codes → sign out; else rejects / refuses the matching request |

Close codes handled: `4401` (unauthorized) and `4410` (session ended) → `onAuthLost` and no reconnect. Other closes: `RealtimeClient` reconnects with backoff 1 s → 2 s → … ≤10 s (reset on `auth.ok`) while it still follows a ticket; `ChatSocket` reconnects lazily on the next request.

### 5.3 Browser storage

| Storage | Key | Value | Writer / reader |
|---|---|---|---|
| sessionStorage | `wallet-agent.session` | JSON `AuthSession {token, expiresAt, address, chainId}` | `sessionStore` (both sign-ins; `apiClient`, `RequireSession`, `LiveChat`, `useAuthSession`) |
| localStorage (memory fallback) | `execution:<ticketId>:step:<n>` | sent tx hash not yet acknowledged by core | `ExecutionPanel.pendingStore` via `runTicket` |

Sign-out only clears `wallet-agent.session` locally; core's `/auth/logout` is never called.

### 5.4 Environment variables

| Variable | Default | Read in | Meaning |
|---|---|---|---|
| `VITE_API_URL` | `/api` | `env.ts`, `vite.config.ts` | API host base (path → proxied; URL → called directly) |
| `API_PROXY_TARGET` | `http://127.0.0.1:8787` | `vite.config.ts` only | Dev proxy target (REST + WS) |
| `VITE_WS_URL` | derived: `<VITE_API_URL>/ws` with `ws:`/`wss:` | `env.ts` | WebSocket URL override |
| `VITE_CHAIN_IDS` | `""` (no chains → wagmi disabled) | `env.ts` | Comma-separated chain ids |
| `VITE_RPC_URL_<id>` | none (chain skipped with a warning) | `env.ts` | RPC URL per chain (required) |
| `VITE_CHAIN_NAME_<id>` | `Chain <id>` | `env.ts` | Display name |
| `VITE_CHAIN_SYMBOL_<id>` | `ETH` | `env.ts` | Native symbol (decimals fixed at 18) |

`VITE_CHAT_MODE` is mentioned in a comment in `backend.ts` but is not read anywhere.

## 6. Interactions with other modules

1. **Sign in (chat page, the primary path).** User opens Chat → `LiveChat` → "Connect <wallet>" (wagmi injected) → `SignInForm` (username/password, optional "Create an account") → `signInWithAccount`: `POST /auth/signup`? → `POST /auth/login` → `GET /auth/nonce` (chain must be in core `AUTH_CHAIN_IDS`) → wallet signs SIWE (domain from core `AUTH_SIWE_DOMAIN`) → `POST /auth/siwe` → session saved in sessionStorage → `ChatView` mounts with a new `ChatSocket`. Other pages (`RequireSession`) and the ticket screen (`useAuthSession`) read the same stored session.
2. **Sign in (ticket screen).** If no stored session fits the connected wallet, `ExecutionView` shows "Sign in with your wallet", which runs the SIWE-only `session.signIn` against `POST /auth/login` (mismatch, §9). Signing in on Chat first makes the ticket screen work.
3. **Chat turn.** `ChatView.send` → `chat.send {chatSessionId, text}` → core chat service runs firewall then agent runtime, streaming `chat.accepted`, `chat.status` (progress label shown in the thinking bubble), optional `chat.warning`, then one final message → appended as user + assistant messages. Stop → `chat.cancel` → core emits its own final (`chat.answer` "Stopped."). First message renames a "New conversation" locally to its first 32 chars. Opening a conversation in the history modal fetches `chat.history`.
4. **Approve & send a transaction.** The agent produces an execution ticket (core orchestrator → execution service); the user opens `/?ticket=<id>` (from an assistant link or an Activity row) → `ExecutionView` → `ExecutionPanel` subscribes `ticket.subscribe` and renders the simulation summary. "Approve and send" → `runTicket`: `POST …/approve {intentHash}` → for each remaining step: switch chain if needed → wallet `sendTransaction` with the request unchanged → keep hash in localStorage → `POST …/steps/:n {txHash}` (retries with backoff on network/5xx) → wait for a `ticket.update` with `executedSteps >= n`, a final status, or a `tx_not_for_ticket` notice for this hash. Wallet decline → `POST …/reject {reasonCode: "wallet_rejected"}`. "Decline"/"Cancel" → `POST …/reject {reasonCode: "user_rejected"}`. A reload after sending but before reporting re-reports the kept hash instead of resending.
5. **Phonebook edit.** Phonebook page loads `GET /phonebook` and `GET /phonebook/blocked`. Add → `POST /add`; edit same name → `PUT /update`; rename → `POST /add` then `DELETE /delete`; delete → `DELETE /delete`; block/unblock → `POST`/`DELETE /phonebook/blocked` (core scopes blocked entries per user and wallet). "Send" prefills Chat with `Send 0.1 ETH to <address>` via `AppContext.recipient`.
6. **Permissions/policy view.** Read-only: `GET /policy` + `GET /policy/across-wallets` rendered as limit rows (native wei → ETH). No edit UI; core's `PUT` routes are unused.
7. **Activity view.** `GET /chat/transactions?limit=50`, client-side status filter, each row links to `?ticket=<id>` (full page navigation into flow 4).

## 7. Error model

| Source | How it surfaces |
|---|---|
| `apiClient` non-2xx | `ApiError(message = reason ?? message ?? "Request failed (N)")` → `useResource.error` → `ErrorState` with Retry (Activity, Permissions, Phonebook contacts). Phonebook mutations → `formError` in the modal; unblock errors → toast. Blocked-list load errors → `console.warn` only. |
| `fetch` network failure (apiClient) | Native `TypeError` message shown in the same places. |
| Not signed in (data pages) | `RequireSession` shows "Sign in first…" + "Go to Chat" instead of calling the API. A 401 from an expired-but-stored token shows as an `ErrorState` (core's error message). |
| Sign-in | `SignInError.message` (mapped from core codes in `accountSignIn`), wallet decline message, or "Sign-in failed. Is the API running?" shown inline in the form. |
| Chat WS | Request errors (`ChatRequestError` from `error` replies, drops, `chat.error` finals) → `ChatView.error` + Retry (resend same text) via `ErrorState`. Auth close codes / auth error codes → `signOut()` → sign-in form. Aborted sends are not shown as errors. |
| Ticket WS | Subscribe refusal → `refusalStatus`: 401 → "Please sign in to review this request."; anything else → "This request does not exist, or it is not yours." Auth loss → `auth.signOut` → sign-in screen. Disconnect → "reconnecting…" indicator, automatic resubscribe. |
| Execution REST | `ApiResult {ok:false, code}` → `RunnerOutcome.refused` → `reasonText(code)` notice. Network errors during step report → `report_failed` notice (hash kept). Network errors thrown by `approve` or by the panel's `reject` are not caught by `ExecutionPanel` (see §9). |
| Wallet | `UserRejectedRequestError`/4001 → ticket rejected + "You declined in your wallet."; other wallet errors → "Your wallet could not send step N. Nothing was sent; you can try again." |
| Toast | `AppContext.notify` messages (phonebook success / unblock errors), auto-dismissed after 5 s. |

## 8. Tests

Run with `npm test` (`vitest run`); assertions use `node:assert/strict`; sockets and `fetch` are fakes.

- **session.test.ts** — SIWE `signIn` builds a message with the server's domain/nonce/chain/uri and posts `{message, signature, accountType}` to `/api/auth/login`; an unsupported chain fails with `CHAIN_NOT_ALLOWED` before the wallet is asked; a refused login surfaces the server's code; `sessionFits` requires same address (case-insensitive) and unexpired.
- **chat.test.ts** — `ChatSocket` authenticates first and routes replies by `replyTo`; `chat.send` streams progress and ends with the answer (warning part first when `chat.warning` arrives); `chat.question`/`chat.blocked`/`chat.error` map to clarification/warning/thrown error; an `error` reply rejects (e.g. `CHAT_BUSY`); Stop sends `chat.cancel` while the turn still ends with its own reply; close 4401 signs out and fails pending requests, a drop reconnects on the next request; `progressLabel` never echoes server text; account sign-in calls signup → login → nonce → siwe with trimmed username and the `loginToken`; wrong password and unsupported network give readable errors without signing.
- **client.test.ts** — execution API client sends JSON with credentials and configured headers and returns the server answer; network failures (`ExecutionApiNetworkError`) vs non-JSON answers (`invalid_response`/`http_N`) are distinct; `toSendParameters` changes nothing; `describeRequest` for native, token transfer and contract call; signed amount formatting.
- **runner.test.ts** — approve then send every step one at a time until succeeded; wrong account sends nothing; wallet switched to the request chain first; wallet decline rejects the ticket while other wallet errors do not; an unreportable hash is kept and re-reported (not resent) on the next run; an already-submitted step is waited for, not resent; a reverted step ends as failed; a `tx_not_for_ticket` notice stops the run; a refused approval sends nothing; `isUserRejection` checks the cause chain; an older notice about another hash does not end a new attempt.
- **socket.test.ts** — `RealtimeClient` authenticates then subscribes and delivers updates; reconnects with backoff after a drop, re-authenticates and resubscribes; final tickets are not resubscribed; a refused subscription reports its code and leaves the socket for others; close 4401 ends the session without reconnect; no token → nothing opened; last unsubscribe sends `ticket.unsubscribe`, closes the socket, and does not reconnect.

No component/page tests exist.

## 9. Notes & observations

**Client/server mismatches**
1. **Ticket-screen sign-in hits the wrong endpoint.** `features/auth/session.ts` `signIn` (used by `useAuthSession` → `ExecutionView`) posts `{message, signature, accountType}` to `POST /auth/login`. Core's `/auth/login` validates the strict `LoginBody {username, password}` and SIWE is at `POST /auth/siwe`, which also requires `loginToken`. That sign-in therefore cannot succeed against the current core; the ticket screen only works when a session from the Chat sign-in is already in sessionStorage. Its test (`session.test.ts`) asserts the `/auth/login` path, so it encodes the old contract. The comments in `session.ts` ("core: POST /auth/login") and README ("Sign in with it (Sign-In with Ethereum)") describe the old flow.
2. **`Idempotency-Key` is not accepted or used by core.** `apiClient` sends it on every non-GET; core never reads it, and core's CORS `allowedHeaders` is `['Authorization', 'Content-Type', 'X-Request-Id']`. In the default same-origin proxy setup this doesn't matter. With a full-URL `VITE_API_URL` (cross-origin), the preflight would not allow this header.
3. **Credentials vs CORS.** Both `apiClient` and the execution client use `credentials: "include"`. Core's `cors()` is configured without `credentials: true`, and the execution handler's own CORS (`allowedOrigins`) is not passed by `app.ts`. Cross-origin credentialed responses would lack `Access-Control-Allow-Credentials`. This only affects full-URL `VITE_API_URL` deployments.
4. **Chat `idempotencyKey` is dropped.** `ChatView` creates and reuses a key for retries, but `createLiveChatBackend.send` doesn't destructure it and the WS `chat.send` schema (strict) has no such field. A retry is a new turn.
5. `ticket.unsubscribed` and the extra `auth.ok` fields are ignored by the client. `chat.question` options are always `[]`, so the suggestion buttons in `StructuredMessage` never render from live data.
6. Type subsets: the client's `TransactionRecord` omits `requestId`/`intentHash`, `TransactionStep` omits `nonce`, `Ticket` omits `userId`/`sessionId`/`simulatedBlock`. All unused, so harmless.
7. `GET /policy` returns 404 when core starts without a policy service (`app.ts` mounts `/policy` only if `deps.policy`). The Permissions page then shows the generic error.

**Behavioural quirks**
- `ExecutionPanel.run()` and `reject()` use `try/finally` without `catch`. An `ExecutionApiNetworkError` thrown by `api.approve` (not wrapped by `runTicket`) or by `api.reject` becomes an unhandled promise rejection, and no outcome is shown.
- Phonebook rename: `save()` merges the result with `old.id === c.id`. After a rename the new id (new name) matches no entry, so the deleted old contact stays in the list and the new one is missing until reload. Contact ids are names. Rename is add-then-delete (not atomic).
- Phonebook `Loading` shows only when both loads are pending (`loading && blockedLoading`). Form `maxLength` 60 vs server name max 64. `ens`, `network`, `note` fields are never editable or sent (always `""` / `"Ethereum"`), and `blank.network` is `"Ethereum Mainnet"`.
- `RequireSession` checks only that a non-expired token is stored, not that it belongs to the connected wallet (Chat and ticket screens do check, via `sessionFits`).
- Sign-out never calls `POST /auth/logout`, so the token stays valid server-side until expiry.
- App: clicking the already-active page in the sidebar doesn't close an open ticket screen (only a page change or "← Back" does). Activity rows use a plain `href="?ticket=…"`, which reloads the page and resets `page` to Chat.
- `useTicket.waitFor` has no timeout; a run waits indefinitely for the confirming update.
- Two `shortAddress` implementations: `components/common/UI.tsx` (no length guard) and `features/execution/transaction.ts` (only shortens strings longer than 12 chars).
- Two separate WebSocket connections (chat and ticket) can be open at once with the same token.

**Dead code / stale comments**
- Unused: `Section`, `downloadJson` (UI.tsx); `ExecutionApi.getTicket` and `headers()`; `MessageContent` kinds `tool` and `result` (never produced); much of `index.css` targets removed pages (settings, privacy, scenario/test lab, wallet sidebar/token cards).
- `eslint-plugin-react-refresh` is installed but not configured.
- Stale comments: `main.tsx` "the app still runs (mock pages)"; `ChatPage.tsx` "mock: always"; `backend.ts` "(VITE_CHAT_MODE=live)" (not read anywhere); `types.ts` "One SSE `ticket` event" and the runner test's "execution API + SSE" (updates now come over WS).
- No TODO/FIXME markers in `frontend/src`.
