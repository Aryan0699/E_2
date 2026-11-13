# Resolve Tool Test Result

**Run date:** 2026-11-14

## Result

```text
Targeted resolver and storage tests: 12 passed, 0 failed, 0 skipped
Complete Input Guardrails suite:      24 passed, 0 failed, 0 skipped
Dependency check:                     no broken requirements
```

Commands executed:

```bash
.venv/bin/python -m unittest \
  input_guardrails.tests.unit.test_storage_v2 \
  input_guardrails.tests.unit.test_resolve_tool -v

.venv/bin/python -m unittest discover -s input_guardrails/tests -t . -v

.venv/bin/pip check
```

## Verified behavior

- The requested `<Number1>`, `<Contact_name1>`, `<Contact_name2>`, and
  `<Public_address1>` values resolved against scoped Stage-4 rows.
- The returned prompt used only `<Resolved1>`, `<Resolved2>`, and later indexes.
- Repeated calls reused the same encrypted resolution rows.
- Phonebook and deterministic ENS fixtures resolved contact/Ethereum names to valid
  Ethereum addresses.
- Missing providers produced PARTIAL/UNRESOLVED results without discarding successful
  replacements.
- A different authenticated user could not access the seeded user's mappings.
- An LLM-provided prompt ID that differed from trusted host context was rejected.
- Raw names, prompts, and resolved addresses were absent from tool responses and
  metadata-only logs.
- Trusted executor lookup returned the raw resolved value only with matching
  user/session/prompt/source scope.
- Concurrent SQLCipher connections allocated one consistent `<Resolved1>` row.
- Existing valid schema-v2 mapping rows survived the additive schema-v3 migration.
- Unexpected schema v1 remained rejected.
- Pre-inserted `<ResolvedN>` text was rejected as placeholder spoofing.
- Existing Stage-3/Stage-4 behavior and both real Horizon integration paths continued
  to pass.

## Log correlation checked

Each tested tool response returned a `request_id`. The same ID appeared in the JSONL
audit record. The record contained only pseudonymous references, status, counts,
reason codes, and duration. It did not contain the request prompt or resolved value.

Runtime log location when using `create_resolve_tool()`:

```text
input_guardrails/logs/resolve.jsonl
```

## Deliberately not executed

- No live ENS/RPC request was made. ENS behavior used a deterministic injected
  callback because the implementation requires the host to own network configuration.
- The ignored runtime vault at `input_guardrails/data/vault_v2.db` was not opened or
  migrated during these tests. Every test used a temporary encrypted SQLCipher file.
- No user's OS-keyring credential was created, changed, or deleted by the test suite;
  test vaults used deterministic test-only key providers.

These exclusions are not counted as passes. Production validation must separately
exercise the configured ENS client, approved OS-keyring backend, and a backed-up copy
of the deployment vault.
