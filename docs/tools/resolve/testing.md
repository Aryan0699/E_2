# Resolve Tool Testing

## Run the tests

From the repository root:

```bash
.venv/bin/python -m unittest \
  input_guardrails.tests.unit.test_storage_v2 \
  input_guardrails.tests.unit.test_resolve_tool -v
```

Run the complete Input Guardrails suite after the targeted tests:

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v
```

The tests use temporary SQLCipher databases and deterministic test-only keys. They do
not open or modify `input_guardrails/data/vault_v2.db` and do not call a live ENS
network. The ENS callback and phonebook records are deterministic fixtures.

## Cases covered

| Case | Expected behavior |
|---|---|
| Canonical Stage-4 placeholders | Match existing scoped rows without format conversion |
| Canonical `<Eth_name1>` | Resolve through the configured ENS provider |
| Direct amount/address | Resolve from encrypted mapping value |
| Contact name | Resolve through the authenticated user's phonebook |
| Repeated call | Reuse the same `<ResolvedN>` rows |
| Different user | Cannot read another user's placeholder |
| Different LLM-provided prompt ID | Rejected unless it matches trusted host context |
| Missing trusted provider value | Return PARTIAL or UNRESOLVED, retaining the token |
| Non-placeholder prompt | Return NO_MATCH without writing a resolution |
| Invalid `other_info` | Return safe ERROR response |
| Tool response and log | Contain no raw names or resolved addresses |
| Executor lookup | Return a raw value only under the complete trusted scope |
| Concurrent Stage-4 allocation | Remain consistent across connections |
| Valid schema v2 | Add only the v3 `tool_resolutions` table and retain mappings |
| Unknown schema | Fail closed without modification |

## Inspect test logs

Unit-test logs are created under a temporary directory and removed at test cleanup.
For a manual runtime test, use the `request_id` returned by `ResolveResponse`:

```bash
rg '"request_id":"<request-id>"' input_guardrails/logs/resolve.jsonl
```

Do not add raw prompt/value logging to simplify debugging. Use response status,
unresolved reason codes, resolver name, counts, and the correlation ID.
