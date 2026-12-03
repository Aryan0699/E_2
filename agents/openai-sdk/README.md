# OpenAI SDK wallet agent

Current architecture, flows, setup and pending work: [implementation handover](../../docs/implementation-handover.md).

Core runs the single-agent wallet runtime in [src/minimal](src/minimal/README.md).
From the repository root, start the backend with:

```bash
cd core
npm run http
```

`npm run http:minimal` explicitly selects the same runtime. For SDK checks, run
`npm run typecheck` and `npm run test:minimal` from this directory.

For a focused terminal view, set `CONSOLE_LOG_MODE=debug` in `core/.env` and
restart the backend. This shows firewall stages, scores, thresholds, verdicts,
and accepted placeholder mappings, followed by readable planner/executor input
and output summaries. Agent summaries retain placeholders, include clarification
questions and answers, and shorten long text with an explicit marker. They are
diagnostic summaries rather than complete SDK payloads. Routine logs and SDK
object dumps are muted in this mode; UI activity traces remain unchanged.

`CONSOLE_LOG_MODE=firewall` shows only firewall diagnostics; `all` restores normal
logging. Both focused modes print accepted placeholder values locally for
debugging. Blocked raw prompts and secrets are not included. Output uses stderr
so the MCP protocol remains on stdout.

An `unsupported_operation` preparation outcome means the execution wallet's
allowed-operation policy rejected that transaction kind. Swaps and token
approvals require `contract_call` permission, including swaps funded with ETH.
The builder receives a plain-language explanation pointing to Permissions;
permission checks remain enforced and a blocked prerequisite cannot supply
proceeds for a dependent payment.
