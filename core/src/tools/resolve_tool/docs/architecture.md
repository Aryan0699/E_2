# Architecture

The LLM-visible arguments are only `prompt` and optional `otherInfo`. The host injects
the authenticated `userId`, `sessionId`, and `source` separately. These context fields
must never be copied from model output.

Both source and resolved placeholder lookups use:

```text
userId + sessionId + source
```

Components:

- `ResolveTool`: validates requests, finds canonical tokens, calls providers, persists
  resolutions, and returns an opaque rewritten prompt.
- `ResolveStore`: asynchronous persistence boundary for an application-owned vault.
- `SQLiteResolveStore`: single-table Node SQLite reference implementation.
- `PhonebookProvider`, `WalletNameProvider`, and `EnsProvider`: trusted resolution
  adapters. Providers may be asynchronous.

Direct categories resolve from their stored values. Contact and Ethereum names require
a trusted provider. Missing or ambiguous recipients remain unresolved so the trusted
client can request an exact ENS name, address, or contact selection.

