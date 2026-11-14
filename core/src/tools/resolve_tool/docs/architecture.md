# Architecture

## Trust boundary

The LLM supplies only `prompt` and optional `other_info`. The host
application supplies `ResolveContext` from authenticated device/session state.
`user_id`, `session_id`, and `source` must never be copied from model output.

The resolver generates a request ID for call correlation. Prompt IDs are not part of
the resolver API or database lookup.

## Components

- `ResolveTool`: validates arguments, identifies canonical placeholders, invokes
  providers, rewrites the prompt, and returns metadata-only results.
- `ResolveStore`: protocol separating the resolver from database ownership and input
  guardrail implementation.
- `SQLiteResolveStore`: single-table reference adapter with atomic, session-scoped
  `<ResolvedN>` allocation.
- Providers: trusted adapters for contact names, wallet aliases, and ENS names.

Numbers, phone numbers, emails, public addresses, and transaction hashes resolve
directly from the stored mapping. Contact and Ethereum names require a trusted
provider.

## Scope

Both source-placeholder lookup and resolved-placeholder lookup use:

```text
user_id + session_id + source
```

The same placeholder text in another scope is unrelated. Resolved numbering starts
at one for each scope and remains stable across calls.

