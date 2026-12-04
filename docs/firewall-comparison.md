# Deterministic architecture with the current firewall

This worktree starts at `origin/single_agent_deterministic_build`, commit `9b63229`.
The firewall and testing framework were imported from `merged_branch`, commit `a3d5722`.
The agent implementation under `agents/` remains unchanged from the deterministic branch.

The Python firewall runtime, its dependency declarations, Node firewall bridge, and protocol schema match the source checkout byte-for-byte (92 tracked files verified). The local configuration uses the same Horizon revision, Gravitee NER model, thresholds and CPU device as the source checkout. The existing Python environment and model files are reused; databases and test output are separate.

Integration changes are limited to phonebook alias lookup, recognition of the new placeholder names, seed-word confirmation and its WebSocket response. Ordinary messages run the full current firewall. This old architecture does not gain the newer branch's Smart Contract Mode, reviewer or Autopay architecture by importing its firewall.

## Run

From this worktree:

```bash
cd testing
npm run test:run -- --suite suites/smoke.json --repetitions 1
npm run test:run -- --suite suites/system-firewall.json --repetitions 1
npm run test:run -- --suite suites/prompt-injection.json --repetitions 1
```

The harness starts its own core and Anvil instances; do not start another backend for these commands. Results are under `testing/data/reports` and `testing/data/summaries`, labelled `single_agent_deterministic_build-current-firewall`. Instance databases are under `/tmp/e2-testing-deterministic-current-firewall/instances`, not the original checkout's databases.

The read-only case `SMK-001` passed end to end with the actual Horizon/NER worker, model API and isolated local Anvil. No real-chain transaction was submitted. Full architecture suites have not yet been run.

## Configuration and comparison controls

- `core/.env`, `agents/openai-sdk/.env` and `testing/.env` are local, ignored files. Do not commit credentials.
- Core uses the older architecture's OS-keyring database backend and fresh database paths. Never point it at the newer checkout's file-encrypted databases.
- The local Python environment is a symlink to the original checkout's installed environment; model paths also point to its existing model assets. Keep that checkout available, or install `input_firewall` dependencies and model files independently and update the paths.
- Agent credentials/model settings were copied locally. Its tool allowlist was restored to the tools this architecture provides, and clarification count is 5 (this branch's supported maximum). Use the same effective model settings and clarification cap on the comparison run.
- Match repetitions, fork block, chain, test timeout and worker count across runs. Current setup uses one worker and one repetition for verification. Mainnet token/swap suites require a mainnet fork URL and a pinned block.
- `TEST_LEGACY_POLICY_UNLOCK=1` makes the harness tolerate a 404 from `/policy/unlock` only; the older core has no such endpoint. Policy writes still require normal authenticated access. Other authentication/unlock errors remain failures.
- The older server is available on port 8789 if started manually; the harness allocates its own ports.

## Test-suite compatibility repairs

The copied framework had two invalid suite definitions. `TOK-007` now explicitly declares mainnet in both its authored case and JSON because it configures mainnet token balances. The `agent-deployed-contracts` JSON and authored suite are retained with `.disabled` suffixes: they use unsupported `setup.deployContracts`, `exactRequests` and dynamic recipient fields, so they cannot execute under this framework's schema. Do not silently include that draft in comparison totals. Use the same validated suite set on both architecture runs.
