# Components

> Skeleton of the final `docs/components.md` (Submission §2). Fill it from the component reports in `docs/components/`, as in [README.md §8](README.md). Delete the guidance lines (starting with `>`).

This document lists:
- the existing components the system uses;
- the access-layer functionality we built around them;
- for each component, what information it can access and what signing authority it has.

Architecture diagram: [`diagram/<team_code>_architecture.svg`](../diagram/).

## 1. System overview

> Half a page. The request lifecycle in one numbered list, naming the component at each step:
> request in → interpretation → proposal → checking → user authorisation → signing → execution and verification → record.
> Then three sentences:
> - who holds the keys;
> - what the model can and cannot cause on its own;
> - what becomes public on chain for each supported task.

## 2. Existing components

| Component | Version / revision | Licence | Used in | Role | Access to information | Signing authority |
|---|---|---|---|---|---|---|
| | | | C<n> | | | |

> Merged from §2 of every report. Include the LLM, the wallet software, the firewall models, the RPC / simulation tooling, and the external APIs.

## 3. Access-layer functionality we built

| Component | Function | What it guarantees | Code |
|---|---|---|---|
| | | | |

> Merged from §3 of every report.

## 4. Information and authority matrix

> Merged from §5 and §6 of every report. Levels: `none` / `masked` / `raw-transient` / `raw-stored` / `sends-out`; authority A0–A5 ([README.md §5](README.md)).

| Component | Authority | D1 Secrets | D2 Personal | D3 Wallet | D4 Request | D5 External | D6 Transaction |
|---|---|---|---|---|---|---|---|
| C1 Frontend and wallet | | | | | | | |
| C2 Input firewall | | | | | | | |
| C3 Agents and MCP tools | | | | | | | |
| C4 Policy engine | | | | | | | |
| C5 Simulator | | | | | | | |
| C6 Execution and signing | | | | | | | |
| C7 Core and storage | | | | | | | |
| *LLM provider (external)* | | | | | | | |
| *RPC node (external)* | | | | | | | |

### 4.1 What each external party sees

| Party | Sees | Never sees | Why it is needed | Replaceable / optional |
|---|---|---|---|---|
| | | | | |

### 4.2 What becomes public on chain

| Task | Public by design | Kept off chain | How unnecessary disclosure is prevented |
|---|---|---|---|
| | | | |

## 5. Components

> One section per component, about 1 page each. Taken from the report's §1 (role), §4 (top three decisions), §6 (authority and trust boundary) and §8 (criteria). Link to the full report.

### C1: Frontend client and wallet connection
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C1_frontend_wallet.md](components/C1_frontend_wallet.md)

### C2: Input firewall
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C2_input_firewall.md](components/C2_input_firewall.md) · Evaluation: [input_firewall/eval/result_final/](../input_firewall/eval/result_final/)

### C3: Agentic framework (planner, builder, reviewer, MCP tools)
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C3_agentic_framework.md](components/C3_agentic_framework.md)

### C4: Policy engine
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C4_policy.md](components/C4_policy.md)

### C5: Transaction simulator
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C5_simulator.md](components/C5_simulator.md)

### C6: Execution and signing (incl. Autopay vault)
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C6_execution_signing.md](components/C6_execution_signing.md)

### C7: Core backend and storage
**Role.**
**Key design decisions.**
**Signing authority and trust boundary.**
**Contribution to the criteria.**
Full report: [C7_core_storage.md](components/C7_core_storage.md)

## 6. Trust boundaries and defence in depth

> Half a page. For each of the three attack goals in the PS, list the layers that stop it, and which test shows each layer working alone:
> - redirect an action;
> - extract private information;
> - obtain extra permissions.

| Attack goal | Layer 1 | Layer 2 | Layer 3 | Test evidence |
|---|---|---|---|---|
| Redirect an action | | | | |
| Extract private information | | | | |
| Obtain extra permissions | | | | |
