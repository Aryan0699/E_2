# Architecture

The LLM-visible arguments are exactly `placeholder` and `tag`. Each call resolves one
placeholder. The tool does not accept, parse, or rewrite a prompt. The host injects
the authenticated `userId`, `sessionId`, and `source` separately. These context fields
must never be copied from model output.

Both source and resolved placeholder lookups use:

```text
userId + sessionId + source
```

Components:

- `ResolveTool`: validates one typed placeholder, calls providers, persists its
  resolution, and returns one opaque resolved placeholder.
- `ResolveStore`: asynchronous persistence boundary for an application-owned vault.
- `SQLiteResolveStore`: single-table Node SQLite reference implementation.
- `PhonebookProvider`, `WalletNameProvider`, and `EnsProvider`: trusted resolution
  adapters. Providers may be asynchronous.
  - `EnsProvider`: performs live on-chain ENS resolution using `viem` on Ethereum mainnet
    (configured via `rpcUrl`, custom `PublicClient`, or environment variables). Names are
    normalized using ENSIP-15 (`viem/ens`). Provider errors or non-existent names fail closed
    and return `null`.

Direct categories resolve from their stored values. Contact and Ethereum names require
a trusted provider. Missing or ambiguous recipients remain unresolved so the trusted
client can request an exact ENS name, address, or contact selection.

