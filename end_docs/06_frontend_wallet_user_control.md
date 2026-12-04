# 06 — Frontend, Wallet Integration, User Control and Autopay

## 1. Motivation and Challenges

### 1.1 User Control over Transaction Execution

The transaction preparation pipeline does not itself authorize the movement of user assets. The frontend provides the interface through which the user supplies missing information, examines the prepared transaction and decides whether to proceed.

Two execution paths are supported: explicit wallet authorization for individual transactions and opt-in Autopay for transfers governed by previously configured vault permissions. Neither path requires the application to import the private key of the user's connected wallet.

### 1.2 Engineering Challenges

|Challenge|Requirement|
|---|---|
|Account identity|Authenticate the user and establish control of the connected wallet while supporting multiple wallets per account.|
|Transaction presentation|Present decoded operations, simulation effects and execution notices without requiring the user to interpret raw calldata or atomic units.|
|Authorization|Distinguish transaction preparation from permission to sign and broadcast.|
|Uncertain execution|Handle wallet rejection, missing transaction hashes and replacement transactions without automatically resending payments.|
|Ongoing permissions|Permit bounded payments without a wallet confirmation for each transfer or access to the user's wallet key.|

---

## 2. Design Decisions

### 2.1 The three levels of action

|Action|Behaviour|Authority|
|---|---|---|
|Explain|Answer questions, retrieve balances, quote prices and analyse contracts using read-only tools.|Agent; no signing required.|
|Prepare|Construct transaction steps and submit them to the preparation pipeline described in Report 05.|Agent proposes; host evaluates and creates the ticket.|
|Sign|Request wallet confirmation for a prepared transaction step.|Connected wallet, following user interaction.|

The agent has no MCP tool for signing or broadcasting transactions.

Autopay is a separate host-managed execution path governed by the user's vault permissions, not a signing capability granted to the agent.

### 2.2 Wallet Connectivity and Integration

Wallet connectivity establishes a communication channel between the application and the user's Ethereum wallet, allowing the application to retrieve the connected account, identify the active network and request message or transaction signatures without accessing the wallet's private key.

Two approaches to wallet integration are relevant to this design.

#### Injected Wallet Provider

Browser wallets such as MetaMask and Rabby expose an EIP-1193 provider within the browser environment. The frontend communicates with this provider to retrieve account information, request network changes and initiate transaction signing.

The communication occurs through the browser's wallet interface without requiring a separate wallet-connectivity relay.

#### WalletConnect Protocol

WalletConnect is a communication protocol that enables decentralized applications to interact with compatible wallets across separate devices or application environments.

A connection is initiated through a QR code or deep link, followed by user approval of the requested session permissions. Subsequent signing requests and responses are exchanged through an encrypted relay channel. Private keys remain within the connected wallet.

#### Architectural Selection

|Property|Injected provider|WalletConnect|
|---|---|---|
|Communication|Browser wallet interface|Encrypted relay communication|
|Connection establishment|Browser wallet approval|QR code or deep link|
|Cross-device connectivity|Limited|Supported|
|External relay dependency|Not required|Required by standard integration|
|Private key ownership|User wallet|User wallet|
|Transaction authorization|Wallet confirmation|Wallet confirmation|

The current implementation uses wagmi 3.7.11 with its `injected()` connector to integrate EIP-1193-compatible wallets.

WalletConnect was not included to avoid introducing an additional relay infrastructure dependency and project-ID configuration. This decision is consistent with the local-first deployment model, although it limits connectivity with standalone mobile wallets.

The distinction concerns the communication architecture rather than ownership of the user's private key.

### 2.3 Two-Step login: password + Sign-In with Ethereum (SIWE)

Authentication combines account-password verification with Sign-In with Ethereum (SIWE, EIP-4361). Password verification authenticates the application account, while the wallet signature establishes control of the connected address.

|Approach|Limitation|
|---|---|
|Wallet signature only|Access to an unlocked wallet could also provide access to application settings.|
|Password only|Does not establish control of the wallet used for transactions.|
|Password and SIWE|Requires both account authentication and wallet ownership during the normal login flow.|

The application separates account identity from wallet identity, allowing multiple linked wallets under one account.

### 2.4 Ongoing Permissions through a User-Owned Vault

The initial Autopay design used an application-generated signing key that held funds transferred by the user. The design was rejected because the key directly controlled those funds without contract-enforced spending restrictions.

|Approach|Design consideration|
|---|---|
|Application-held payment account (v1)|Direct signing authority over the funds held in that account.|
|ERC-4337 session keys / ERC-7579 modules|Requires compatible smart-account infrastructure.|
|ERC-20 allowance to a spender contract|Token-specific authorization; an insufficiently restricted allowance can expose user funds.|
|User-owned AutopayVault (v2)|Separates vault ownership, deposited assets and delegated payment execution through contract-enforced limits.|

In the current design, the user deposits assets into a vault owned by their wallet. A separate local executor account submits payment transactions. Its authority over the vault is restricted by the contract's payment function, recipient allowlist and spending limits. The owner retains the ability to modify or revoke that permission on-chain.

---

## 3. Architecture and Implementation

### 3.1 Frontend Components and Communication

|Component|Responsibility|
|---|---|
|Chat|Conversation, clarification, transaction review and execution-mode selection.|
|Permissions|Wallet-specific and aggregate spending restrictions.|
|Phonebook|Contact management, address resolution and recipient blocklist.|
|Settings|Model providers, API keys, local endpoints and advanced mode.|
|Activity|Execution tickets, transaction hashes and statuses.|
|Autopay|Vault management, payment restrictions and revocation.|
|Smart Contract Mode|Contract interaction workflows described in Report 07.|

Real-time communication uses a WebSocket connection authenticated through a session token in its initial message. The connection enforces a rate limit of 30 messages per 10 seconds.

### 3.2 Authentication and Session Management

During normal login, the core verifies the account password using scrypt, issues a short-lived login token and completes a SIWE challenge. The resulting opaque bearer session is associated with the user, wallet address and chain.

|Parameter|Configuration|
|---|---|
|Login token validity|5 minutes|
|SIWE nonce validity|5 minutes; single use|
|Account lockout|15 minutes after 3 failed attempts|
|Session lifetime|12 hours by default|
|Policy unlock|5 minutes after password re-verification|

Policy modification requires a fresh password check even within an authenticated session. The session-resume limitation is described in §5.2.

### 3.3 Clarification and Transaction Review

Missing or conflicting transaction information is handled through clarification cards. User responses pass through the input firewall before further model processing.

The transaction approval card is constructed from host-generated execution ticket data rather than the model's textual description.

|Displayed information|Content|
|---|---|
|Decoded operation|Human-readable transaction description.|
|Transaction parameters|Sender, recipient, value, chain and expiry.|
|Simulation results|Asset balance changes and gas information.|
|Execution notices|Unexpected effects identified during simulation.|
|Excluded operations|Removed steps and their recovery reasons.|
|Intent hash|Identifier binding the reviewed intent to simulation evidence.|

Advanced mode additionally exposes tool calls, reviewer verdicts, policy decisions and simulation records.

### 3.4 Wallet Integration and Execution

The browser-wallet signing runner implements the authorization protocol defined in Report 05.

**Claim → Wallet preflight → Authorize → Wallet confirmation → Hash submission**

The frontend checks the connected account and chain against the execution ticket before requesting the authorized transaction. Transaction signing and broadcasting occur through the connected wallet using wagmi.

The returned transaction hash is submitted to the host and retained in local storage to support reporting after a page reload.

|Execution condition|Frontend behaviour|
|---|---|
|Account or chain mismatch|Requires the user to switch before proceeding.|
|Wallet rejection|Skips the rejected step and its dependants.|
|Uncertain broadcast|Provides reconciliation actions without automatic resubmission.|
|Transaction replacement|Reflects replacement tracking performed by the verifier.|
|Partial execution|Displays individual confirmed, failed and skipped steps.|

The execution panel reflects host-verified outcomes. Transaction hashes and statuses remain accessible through the Activity page for independent inspection.

### 3.5 Autopay v2: Delegated Payment Execution

Autopay implements the delegated payment design introduced in §2.4.

Autopay uses the standard preparation pipeline described in Report 05, followed by additional eligibility checks and a separate signing mechanism.

**Preparation → Autopay ticket → Eligibility recheck → eth_call → Executor signing → Vault execution → Verification**

Execution requires an active vault on the selected chain, ownership by the connected wallet and explicit request-level Autopay selection.

Autopay is disabled by default in the application configuration but enabled in the supplied Docker Compose configuration.

#### On-Chain and Local Policy

The vault supports native ETH and ERC-20 payments through `executeAutopay`. Arbitrary contract execution is not supported.

|Hard policy (on-chain)|Soft policy (local)|
|---|---|
|Authorized executor|Additional application-level restrictions|
|Active state and expiry|Equal or earlier expiry|
|Recipient allowlist|Equal or narrower allowlist|
|Per-transaction and period limits|Equal or lower spending limits|
|Minimum payment interval|Equal or longer interval|
|Enabled assets and sufficient balance|Local payment pause|

The local policy must remain a subset of the on-chain permissions. When on-chain restrictions are reduced, the application adjusts the corresponding local policy and records the change.

Hard policy is enforced by the vault contract for every payment. Soft policy applies only to application-managed execution; the implications of executor compromise are described in §4.5.

#### Executor Key Management

The executor key is generated locally and encrypted at rest using a master key backed by the OS keyring or the configured Docker file backend. The keystore is managed by the core HTTP process and is not imported by the agent or MCP server.

The executor account is intended to hold gas funds, while payment assets remain in the vault.

Before each payment, the application rechecks eligibility and evaluates the vault operation using `eth_call` from the executor address. The execution verifier subsequently compares the submitted executor-to-vault transaction with the prepared payment.

#### Ownership and Revocation

Vault configuration, executor replacement, withdrawals and permission changes require the owner wallet through `onlyOwner` access control.

The owner can revoke delegated payment authority using `revoke()` or revoke and withdraw specified assets using `revokeAndWithdraw(tokens)` independently of the application.

Local pausing restricts application-managed payments, while on-chain revocation removes the executor's contract permission once the revocation transaction takes effect.

---

## 4. User Interaction, Information Management and Trust Boundaries

Report 05 describes the host-side preparation and verification architecture. This section describes its interaction with the user, the scope of maintained information and the additional boundaries introduced by wallet connectivity and Autopay.

### 4.1 User Interaction Flow

|Stage|User interaction|Application behaviour|
|---|---|---|
|Connection and authentication|Connect a wallet, enter the account password and sign the SIWE challenge during normal login.|Establish the authenticated identity and wallet context.|
|Configuration|Configure model providers, permissions and contacts as needed.|Maintain settings for subsequent requests.|
|Conversation|Create or resume a chat and submit a request or attachment. Select Autopay before submission if delegated payment execution is intended.|Associate the request with the active conversation and execution mode.|
|Clarification|Answer questions when information is missing or ambiguous.|Continue preparation using the screened response.|
|Review|Inspect the prepared operations, simulation results and notices.|Present the execution ticket and applicable progress information.|
|Execution|Confirm ordinary transactions in the wallet; for Autopay, eligible payments proceed under previously configured vault permissions.|Follow the selected execution path described in §3.4 or §3.5.|
|Monitoring|Inspect progress, final status and activity history.|Present host-verified outcomes and transaction references.|

Read-only requests return information in chat without requiring transaction authorization. Simulation-only requests do not initiate signing. Configuration is not required to be repeated for every request. For Autopay, the request-level selection is made before preparation, rather than as a separate per-payment approval after review.

### 4.2 User Information and State Management

|Information domain|Maintained information|Scope|
|---|---|---|
|Account|User identity and linked wallet addresses.|Application user|
|Authentication|Session token, authenticated wallet and chain.|Authentication session|
|Wallet connectivity|Currently connected address and active chain.|Browser wallet connection|
|Conversation|Message history, clarification responses and active request state.|Conversation session|
|Configuration|Model provider, model selection, API credentials and contacts.|Application user|
|Financial policy|Allowed chains, operations, spending limits and recipient restrictions.|User and applicable wallet|
|Execution records|Tickets, simulation summaries, step statuses and transaction hashes.|Execution request|
|Autopay|Vault configuration, executor information and local payment restrictions.|Owner wallet and chain|

Multiple wallets can be linked to one application account, but an address already associated with another account is rejected (`WALLET_TAKEN`). Conversation history belongs to the application user; transaction preparation and execution are associated with the relevant wallet and chain.

The core maintains persistent application records, while the frontend maintains the active interaction state and receives updates over the authenticated WebSocket. The live wallet connection is distinct from the authenticated session; the signing runner checks the connected account and chain against the ticket before wallet interaction.

### 4.3 Information Access

|Component|Accessible information|
|---|---|
|Browser frontend|User-facing account data, conversation history, settings, review cards and session state.|
|Core HTTP process|Local user records, transaction parameters, policies, execution evidence and executor keystore.|
|Input firewall|Submitted input and sensitive information requiring screening.|
|AI agent|Filtered model context, permitted tool results and restricted execution summaries.|
|Connected wallet|Authentication challenges and transaction signing requests.|
|External model provider|Model-bound context and tool information supplied through the configured API.|
|RPC provider|Blockchain queries and associated network metadata, as described in Report 05.|
|AutopayVault|Public on-chain assets, owner, executor, hard policy and payment transactions.|

This table describes component-level information visibility. Filtering and disclosure mechanisms are covered in the preceding reports; it is not an exhaustive access-control audit.

### 4.4 Deployment and User Independence

|Deployment boundary|Components|
|---|---|
|Browser|React frontend and injected wallet interface.|
|User-controlled application environment|Core HTTP/WebSocket server, agent runtime, MCP tools, input firewall, policy engine and local databases.|
|Local simulation environment|Request-scoped Anvil subprocesses.|
|External services|Configured model APIs, RPC endpoints and additional information services.|
|Blockchain|Broadcast transactions and deployed AutopayVault contracts.|

The application supports Docker-based and manual deployment on the user's machine. A team-operated backend is not required for wallet authorization or local Autopay execution. Local deployment does not imply offline operation or complete information confidentiality: external services receive data required by their interfaces, and on-chain vault configuration and transactions are publicly observable.

### 4.5 Authorization and Trust Boundaries

|Component|Authority|
|---|---|
|AI agent|Propose operations through available tools; no direct signing, broadcasting or settings-management tools.|
|Browser frontend|Request host operations and initiate wallet interaction; no independent signing authority.|
|Policy engine and simulator|Evaluate proposed operations and execute against temporary local state, respectively; see Report 05.|
|Core HTTP process|Manage sessions and tickets, coordinate verification and submit eligible Autopay payments using the executor key.|
|Connected wallet|Sign authentication messages and ordinary transactions; authorize vault administration.|
|Autopay executor|Sign transactions from its own address and exercise contract-defined payment permissions.|
|AutopayVault|Enforce on-chain payment and administrative access conditions.|

The application does not store the user's connected wallet key. The Autopay executor is a separate signing key with actual authority over deposited vault assets through the contract. Its signing capability is not inherently restricted to a particular function.

A compromised executor can bypass preparation, review and local soft restrictions by submitting direct transactions, but remains subject to the vault's hard policy, assuming the contract behaves as specified. Payments within those permissions may still be unwanted. Deposited balances, recipient selection, spending caps and expiry determine the user's exposure; on-chain revocation is described in §3.5.

For ordinary transactions, the review card presents the prepared request and the wallet authorizes the transaction. Post-submission verification can detect discrepancies and stop subsequent operations, but cannot reverse a transaction already broadcast (Report 05 §3.7).

---

## 5. Evaluation and Limitations

### 5.1 Experimental Evidence

|Evaluation|Reported result|
|---|---|
|Autopay vault contract and execution-flow integration tests (local Anvil)|13 + 10 + 1 passing tests reported in the component breakdown.|
|Autopay integration suite (Report 05 §5.1)|25/25 passed.|
|Autopay unit tests|11 passed.|
|Frontend unit tests|Not run for this report.|
|User usability study|Not performed.|

The detailed Autopay breakdown accounts for 24 passing tests, whereas the aggregate evaluation in Report 05 lists 25. The supplied records do not identify the additional test, so the two figures are retained separately rather than combined or treated as separate test runs.

The reported integration results provide evidence for the tested vault and execution flows. They do not establish comprehensive frontend correctness, contract security or usability with real users.

### 5.2 Current Limitations and Future Work

|Area|Current limitation|Potential improvement|
|---|---|---|
|Wallet connectivity|Injected connectors only; no WalletConnect QR flow.|Add mobile wallet integration with an explicit relay trust model.|
|Session termination|The frontend does not invoke logout; default session lifetime is 12 hours.|Add logout and idle-session expiry.|
|Session resume|`POST /auth/resume` can restore a session for a linked wallet without a fresh SIWE challenge.|Require renewed wallet authentication and document the resume contract.|
|Authentication rate limits|Account lockout exists, but no additional auth-route rate limit is reported.|Add rate limits addressing attempts across multiple accounts.|
|HTTP security|No CSP, HSTS or Helmet headers are reported; deployment relies on loopback binding and nginx.|Configure appropriate browser and transport security headers for the deployment environment.|
|Review usability|Notices and transaction descriptions depend on user interpretation.|Improve risk presentation and evaluate it with users.|
|Autopay scope|ETH/ERC-20 transfers only; one vault per chain.|Evaluate narrowly scoped typed actions if additional operations are required.|
|Autopay availability|The core must be running and the executor must have sufficient gas funds.|Consider a user-operated relayer if continuous availability is required.|
|Privacy configuration|No user-facing per-category redaction controls.|Introduce configurable sharing restrictions.|
|Delegated authority|Executor compromise exposes the remaining permissions described in §4.5.|Configure conservative vault permissions and retain independent on-chain revocation.|

Autopay currently describes request-selected delegated payment execution. A standalone recurring-payment scheduler is not established by the supplied implementation documentation.
