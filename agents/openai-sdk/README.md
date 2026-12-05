# OpenAI SDK wallet agent

Current architecture, flows, setup and pending work: [implementation handover](../../docs/implementation-handover.md).

Core runs the planner runtime in [src/planned](src/planned/README.md) by default; the single-agent runtime is in
[src/minimal](src/minimal/README.md).
From the repository root, start the backend with:

```bash
cd core
npm run http
```

`npm run http:planned` explicitly selects the same runtime; `npm run http:minimal` runs the single agent instead. For SDK checks, run
`npm run typecheck` and `npm run test:minimal` from this directory.

For a focused terminal view, set `CONSOLE_LOG_MODE=debug` in `core/.env` and
restart the backend. This shows firewall stages, scores, verdicts and counts,
plus agent request/history sizes and structured reply status. Prompt text,
model replies, tool arguments and placeholder values are omitted.

`CONSOLE_LOG_MODE=firewall` shows only firewall diagnostics; `all` restores normal
operational logging. Output uses stderr so the MCP protocol remains on stdout.
The authenticated UI activity traces remain available to the request's owner.

An `unsupported_operation` preparation outcome means the execution wallet's
allowed-operation policy rejected that transaction kind. Swaps and token
approvals require `contract_call` permission, including swaps funded with ETH.
The builder receives a plain-language explanation pointing to Permissions;
permission checks remain enforced and a blocked prerequisite cannot supply
proceeds for a dependent payment.
