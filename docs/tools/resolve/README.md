# Resolve Tool

## What this implementation does

The `resolve` tool converts Input Guardrails placeholders into new opaque
`<ResolvedN>` placeholders. The LLM receives the rewritten prompt but never receives
the value behind `<ResolvedN>`.

Supported input tokens use the same canonical convention as Stage 4:

- `<Number1>`;
- `<Contact_name1>`;
- `<Eth_name1>`;
- `<Phone_number1>`;
- `<Email_id1>`;
- `<Public_address1>`;
- `<Transaction_hash1>`.

The resolver does not accept a second `#s...` alias convention. This keeps the exact
placeholder emitted by Stage 4 unchanged through the rest of the workflow.

Direct values—numbers, phone numbers, emails, public addresses, and transaction
hashes—resolve from the encrypted Stage-4 mapping. Contact and Ethereum names require
a trusted host provider such as `PhonebookProvider`, `WalletNameProvider`, or
`ENSProvider`. Missing providers or values produce partial results instead of causing
resolved items to be discarded.

## Tool request and trusted context

The LLM-visible arguments are exactly:

```json
{
  "prompt_id": "p1",
  "prompt": "send <Number1> to <Contact_name1>",
  "other_info": null
}
```

The host must inject authenticated context separately:

```python
from tools.resolve import ResolveContext

context = ResolveContext.validate(
    user_id=authenticated_user_id,
    session_id=current_session_id,
    prompt_id=current_prompt_id,
    source="USER",
)
response = resolve_tool.call(tool_arguments, context=context)
```

Never copy `user_id`, `session_id`, `prompt_id`, or `source` from LLM arguments. The
visible `prompt_id` must equal the trusted context value, and every database lookup
includes the complete scope. `other_info` is optional
untrusted hint data: a custom provider may inspect it, but it cannot change lookup
scope.

## Tool response

```json
{
  "request_id": "7fb...",
  "prompt_id": "p1",
  "status": "SUCCESS",
  "resolved_prompt": "send <Resolved1> to <Resolved2>",
  "resolutions": [
    {
      "placeholder": "<Number1>",
      "resolved_placeholder": "<Resolved1>",
      "tag": "number",
      "resolver": "vault_direct"
    },
    {
      "placeholder": "<Contact_name1>",
      "resolved_placeholder": "<Resolved2>",
      "tag": "contact_name",
      "resolver": "phonebook"
    }
  ],
  "unresolved": [],
  "warnings": [],
  "error_code": null,
  "log_written": true
}
```

Possible statuses are `SUCCESS`, `PARTIAL`, `UNRESOLVED`, `NO_MATCH`, and `ERROR`.
Unresolved input tokens remain unchanged in `resolved_prompt`.

The trusted executor—not the LLM—may obtain values with:

```python
values = resolve_tool.lookup_for_execution(
    {"<Resolved1>", "<Resolved2>"},
    context=context,
)
```

That method requires the same complete host context and must not be registered as an
LLM-callable tool.

## Persistence

Vault schema v3 adds `tool_resolutions` to the two existing mapping tables. A row
contains user/session/prompt/source scope, source placeholder, `<ResolvedN>`, encrypted
resolved value, source tag, resolver name, and creation time. Allocation uses
`BEGIN IMMEDIATE`, is idempotent, and is unique per prompt scope. Opening a valid v2
vault performs an additive migration; other unexpected schemas still fail closed.

## Request/response logs

`create_resolve_tool()` writes metadata-only JSONL to:

```text
input_guardrails/logs/resolve.jsonl
```

The tool response's `request_id` is the correlation key. To find one call:

```bash
rg '"request_id":"7fb' input_guardrails/logs/resolve.jsonl
```

Each line contains timestamp, request ID, HMAC user/session/prompt references, source,
status, counts, unresolved reason codes, and duration. It does not contain prompts,
raw IDs, original placeholder values, resolved addresses, or `other_info`. Runtime
logs and locks are excluded from Git.

## Lifecycle

Create one tool for the host process and close it during shutdown:

```python
from tools.resolve import PhonebookProvider, create_resolve_tool

tool = create_resolve_tool(providers=(PhonebookProvider(phonebook_records),))
try:
    result = tool.call(tool_arguments, context=context).to_dict()
finally:
    tool.close()
```
