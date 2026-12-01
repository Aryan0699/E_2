# Phonebook, blocked addresses and placeholder references

Verified against branch `single_agent_and_planner_agent` at `05869e8` (2026-12-01). Source: `core/src/phonebook/database.ts`, `core/src/http/{routes,controllers,services}/phonebook.*`, `core/src/reference-resolver.ts`, `core/src/chat/reference-gate.ts`, `core/src/chat/rehydrate.ts`, `core/src/autopay/autopay.reference-gate.ts`, `core/src/repositories/vault/*`, `core/src/repositories/reference-origins.repository.ts`, `core/src/mcp/mcp_tools/resolve.ts`, `core/src/firewall/vaultBridge.ts`. The Python detection side is in [firewall.md](firewall.md); the tool behaviour is in [tools.md](tools.md).

## 1. Purpose & scope

The model must never see real addresses, contact names or amounts that came from the user or from attachments. The firewall replaces them with **placeholders** (`<Placeholder_Public_address1>`, `<PlaceholderContactName1>`, ...) and stores the real values in an encrypted **vault**, scoped to one user and one chat session. A host-side **reference gate** swaps placeholders for real values on tool input and masks real values on tool output; **rehydration** puts real values back into replies for the owner only. The per-user **phonebook** maps contact names to addresses; the **blocked list** feeds the policy engine's recipient check.

| File | Lines | Role |
|---|---:|---|
| [phonebook/database.ts](../../core/src/phonebook/database.ts) | 181 | `phonebook_contacts` and `phonebook_blocked` access, name normalisation |
| [http/services/phonebook.service.ts](../../core/src/http/services/phonebook.service.ts) | 61 | Not-found / exists to HTTP errors |
| [http/controllers/phonebook.controller.ts](../../core/src/http/controllers/phonebook.controller.ts) | 76 | Body schemas; blocked entries scoped to the session wallet |
| [http/routes/phonebook.routes.ts](../../core/src/http/routes/phonebook.routes.ts) | 40 | `/phonebook/*`, `user` actor |
| [chat/reference-gate.ts](../../core/src/chat/reference-gate.ts) | 127 | `createReferenceGate`: `resolveArgs` and `maskOutput` |
| [autopay/autopay.reference-gate.ts](../../core/src/autopay/autopay.reference-gate.ts) | 39 | Wraps the gate; forces account/chain for opted-in Autopay requests |
| [chat/rehydrate.ts](../../core/src/chat/rehydrate.ts) | 45 | Placeholders to real values for the owner's socket |
| [reference-resolver.ts](../../core/src/reference-resolver.ts) | 184 | Legacy placeholder-only transfer to `ExecutionIntent` resolver |
| [repositories/reference-origins.repository.ts](../../core/src/repositories/reference-origins.repository.ts) | 22 | Provenance of derived references |
| [repositories/vault/vault.repository.ts](../../core/src/repositories/vault/vault.repository.ts) | 377 | Encrypted vault: allocation, lookup, delete |
| [repositories/vault/vault.constants.ts](../../core/src/repositories/vault/vault.constants.ts) | 52 | Categories, prefixes, `VAULT_SCHEMA_VERSION = 10` |
| [firewall/vaultBridge.ts](../../core/src/firewall/vaultBridge.ts) | 46 | Serves Python's `vault.resolve` from the core-owned vault |
| [mcp/mcp_tools/resolve.ts](../../core/src/mcp/mcp_tools/resolve.ts) | 207 | `resolve` tool: contact/ENS placeholder to public-address placeholder |

## 2. Phonebook

Table `phonebook_contacts(user_id, name, address, created_at, updated_at, PRIMARY KEY(user_id, name))` (migration 20) in the encrypted app DB. Every function is scoped to the authenticated user id.

- **Names**: new names are `NFKC` + lowercase, 1-64 chars, **no whitespace** (`normalizeName`, controller `name` schema). Legacy rows may contain spaces/case: `getContact` compares using the same normalisation with `allowLegacyWhitespace`, and returns a contact **only if exactly one row matches**, so two legacy rows that normalise equal are never silently chosen (they resolve to "not found"). `deleteContact` first tries an exact-spelling match so the UI can delete one of the ambiguous rows.
- **Addresses**: any `0x` 40-hex accepted with `isAddress(strict:false)` (checksum not enforced), stored lowercase, no whitespace.
- `addContact` returns false on a normalised-name collision (409 `CONTACT_EXISTS`); `updateContact` 404 `CONTACT_NOT_FOUND`.
- Routes: `GET /phonebook/`, `POST /add`, `PUT /update`, `DELETE /delete {name}`, all behind `authenticate(['user'])`. Body limit 32 KB global JSON parser.
- The firewall receives the user's contact names (`container.ts:67`, `getContactNames`) so a saved name is detected as `contact_name` rather than an unsaved `person_name`.

### 2.1 Blocked addresses

Table `phonebook_blocked(user_id, wallet_id, blocked_address, name, PK(user_id, wallet_id, blocked_address))` (migration 23).

- Routes: `GET/POST/DELETE /phonebook/blocked`. The controller **always** scopes to the session's connected wallet (`walletIdOf`, lowercase), so entries are per (user, connected wallet). The global `'*'` wallet id is read by `listBlockedContacts`/`isContactBlocked` (`wallet_id IN (?, '*')`) but **nothing in the API writes `'*'`** (only if `session.address` were empty).
- `blockContact` upserts by address; an optional name must be unique per (user, wallet) among different addresses (`BLOCKED_NAME_EXISTS` 409).
- **Enforcement**: `mcp/host_runtime.ts:452-457` supplies `getPhoneBook(userId, walletId)` to the policy engine adapter, which calls it per step with `resolvedIntent.account.address`; `policy/pre-policy.ts:101-103` denies `RECIPIENT_BLOCKED` when the step recipient is in the list. The reviewed-execution policy fingerprint includes the whole `phonebook_blocked` table of the user (`reviewed-execution.ts:30`), so a change after review invalidates publication.
- The block check looks at the **recipient parsed from the step** (transfer destination or tagged address parameters); it does not protect against recipients hidden in un-tagged calldata (see policy.md for `not_evaluated` handling).

## 3. Placeholders and the vault

### 3.1 Categories and name formats (`vault.constants.ts`)

| Category | Placeholder | Notes |
|---|---|---|
| `ethereum_name` | `<Placeholder_Eth_nameN>` | ENS name |
| `contact_name` | `<PlaceholderContactNameN>` | saved phonebook name; legacy `<Placeholder_Contact_nameN>` and `<Placeholder_NameN>` map here |
| `person_name` | `<PlaceholderNameN>` | detected name that is not a saved contact |
| `phone_number`, `email_id` | `<Placeholder_Phone_numberN>`, `<Placeholder_Email_idN>` | |
| `public_address` | `<Placeholder_Public_addressN>` | legacy `<ResolvedN>` maps here |
| `unclassified_value` | `<Placeholder_Unclassified_ValueN>` | address-like values with invalid checksum |
| `transaction_hash` | `<Placeholder_Transaction_hashN>` | |
| `number` | `<Placeholder_NumberN>` | amounts, calculator and `to_base_units` results |

Table `placeholders(user_id, session_id, wallet_address, source, placeholder, value, PK(user_id, session_id, placeholder))` plus `session_placeholder_counters(user_id, session_id, tag, next_index)`; opened through the SQLCipher connector (`VAULT_DB_PATH`, default `core/data/firewall_vault.db`). `source` is `USER` (typed text) or `EXTERNAL` (attachments, web extraction).

### 3.2 Scoping and collision rules

- **Scope key is (user id, chat session id)**. A placeholder name is only meaningful inside the chat that allocated it; the same name in another chat or for another user resolves to nothing (`findMappingsByName` filters on user, session and source).
- **One counter per (user, session, category)**, allocated inside an IMMEDIATE transaction, shared by USER and EXTERNAL text, so names never collide within a chat; `reused` is always false (no value de-duplication: retries allocate new names, vault.repository.ts:61-62).
- A single Python batch must carry exactly one scope (user, session, prompt, source, wallet) or `MAPPING_SCOPE_MISMATCH`; duplicates give `DUPLICATE_MAPPING_IDENTITY`.
- Mappings are committed only after the Python classifier accepts the prompt (firewall); the SQLite transaction commits before the RPC response (vaultBridge.ts header).
- `wallet_address` is stored for USER rows (the connected wallet at resolution time) and null for EXTERNAL.
- `deleteChatMappings(userId, sessionId)` removes mappings and counters; `DELETE /chat/sessions/:id` calls it, and `chat-history.repository.ts:63` deletes `reference_origins` for the chat.
- ENS and contact resolution is **USER-source only**: `resolve.ts` looks up `source:'USER'` rows (lines 147 and 189), so a contact or ENS name appearing only in attachment text cannot be turned into a trusted address through the phonebook path.
- `resolve` output is a fresh `public_address` USER placeholder via `addPhonebookAddress` (value = phonebook or ENS address, lowercased). `<PlaceholderNameN>` (person) always returns `NEEDS_INPUT`.

### 3.3 Reference gate (`chat/reference-gate.ts`)

`resolveArgs(args, scope)`: collects every string in the tool arguments, finds `<Name123>` tokens, keeps those matching `KNOWN_REFERENCE`, and reads rows for `(userId, chatSessionId)` from **both** `USER` and `EXTERNAL` sources. Failures are fail-closed with codes:

- unknown token: `REFERENCE_NOT_FOUND`
- `contact_name`: `CONTACT_NEEDS_RESOLUTION` (call `resolve` first)
- `person_name`: `NAME_NEEDS_INPUT`
- `unclassified_value`: `UNCLASSIFIED_VALUE`

Everything else is textually replaced with its real value. Scope comes from the verified host (`ChatScope`), not model arguments. `withAutopayAccount` then, for `executionMode:'autopay'` and calls with a `steps` array, **overwrites `chainId` and `account`** with the autopay wallet (`AUTOPAY_SESSION_INVALID` if none).

`maskOutput(text, scope)`: loads up to 10,000 mappings of the chat; builds value to placeholder map (excluding `number` rows and values shorter than 6 characters), case-insensitive; also masks bare 40-hex address bodies when left-padded by 24 zeros (log topics, ABI words) or standing alone. Longest values first.

### 3.4 Rehydration (`chat/rehydrate.ts`)

Applied only to replies sent to the owning socket: replaces `<[A-Za-z_]+[1-9]\d*>` with the vault value for that user and chat, across both sources; unknown/invented placeholders stay unchanged. Logs, DB and the model keep placeholders.

### 3.5 `reference_origins`

Table `reference_origins(user_id, session_id, reference, origin_json, PK(user_id, session_id, reference))` (migration 38), written with `ON CONFLICT DO NOTHING` (first origin wins) by `to_base_units`, `reference_calculator`, `resolve` (`host_runtime.ts:193,261`) and by reviewed execution (`reviewed-execution.ts:117`). It records how a derived reference was produced (source references, expression, conversion) so the intent reviewer can trace hidden numbers; it holds provenance, not a second value store. Deleted with the chat.

### 3.6 `reference-resolver.ts` (legacy)

`ReferenceResolver.resolve(request, context)` turns a placeholder-only transfer request (`native_transfer` / `erc20_transfer` with `<Placeholder_Public_address|Number>` or `<Resolved>` references) into an `ExecutionIntent`: context checked with a strict schema, `CHAIN_MISMATCH` against the signed-in chain, vault lookup by exact (user, session, source), `REFERENCE_AMBIGUOUS` if two rows share a name, category checks (recipient categories vs `number`), zero-address rejection, exact base-unit conversion with precision check, deterministic `requestId` UUIDv8 from SHA-256. In production it is only constructible via `container.createReferenceResolver` and **no caller exists** outside tests; the live path is builder tools + the orchestrator's `materializeExecutionIntent`. Treat it as reference code.

## 4. Configuration

| Knob | Value | Where |
|---|---|---|
| `VAULT_DB_PATH` | `core/data/firewall_vault.db` | env.ts |
| Vault schema version | 10 | `vault.constants.ts:5` |
| Max names per lookup | 512 (`VAULT_QUERY_FAILED`) | `findMappingsByName` |
| Gate/rehydrate row cap | 10,000 | reference-gate.ts, rehydrate.ts |
| Mask minimum length | 6 chars | reference-gate.ts |
| Contact name length | 1-64, no whitespace for new names | phonebook controller |

## 5. Trust boundary

Enforced in code: scope (user, chat) comes from the verified host; cross-user and cross-chat placeholder reads return nothing; contact/ENS names must pass through `resolve` (host-side phonebook/ENS lookup, USER-source only) before they can be used as addresses; unclassified and person names are refused; blocked recipients are denied by the policy engine before simulation and are part of the publish-time fingerprint; real values are only restored for the authenticated owner.

## 6. Known issues / limitations / pending work

1. **Blocked list is keyed by the connected wallet, but policy lookup uses the execution account.** For Autopay the account is the autopay wallet address, which has no blocked rows and no saved policy (`policy-engine.adapter.ts:84-92,120`), so the user's blocked recipients are not enforced on Autopay tickets. See [autopay.md](autopay.md) issue 1.
2. **Gate accepts `EXTERNAL`-source references in tool args** (`reference-gate.ts` reads both sources). A `public_address` placeholder created from attachment text or extracted web content can therefore be used as a recipient if the builder passes it; protection relies on the builder, reviewer and trust labels, not on the gate. Contacts/ENS from external text are blocked only on the `resolve` path.
3. **No de-duplication of values**: the same address mentioned in two prompts gets two placeholders; the reviewer must compare real values via origins, not names.
4. **`maskOutput` is exact-string masking**: it misses transformed values (checksum vs lowercase is handled; split, spaced, URL-encoded or partially truncated values are not), values shorter than 6 characters, and all `number` rows by design. The handover notes the privacy audit of tool outputs is still outstanding.
5. **Mask/rehydrate scan whole chat on every call** (up to 10,000 rows, O(rows) regex alternation built per call); a very long chat degrades latency and `MAX_ROWS` silently truncates masking beyond the cap (`reference-gate.ts:21`).
6. **Phonebook addresses are not checksum-validated** (`isAddress(strict:false)`), and a contact can be changed after a transaction was reviewed; resolution happens at `resolve` time, and the resolved placeholder keeps the old address for that chat.
7. **Whitespace and case rules differ between legacy and new rows**; ambiguous legacy names are unresolvable until the user deletes one (`getContact` returns undefined on 2+ matches), which surfaces as `NOT_FOUND` to the model.
8. **Global blocked scope `'*'` has no write API**; the read path supports it, which is dead capability and could confuse auditors.
9. `reference_origins` insert is first-write-wins; a corrected origin for the same reference name is ignored.
10. Pending: legacy `reference-resolver.ts` is unused in production; the privacy/firewall critical audit (handover section 10, P1) including source-trust labels, collisions and log hygiene is still outstanding.
