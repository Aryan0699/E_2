# Session Resolve Tool

This package is a standalone prototype and is not registered in the running MCP
server. The production `resolve` tool is `core/src/mcp/mcp_tools/resolve.ts`; it
looks up phonebook names and saves `<Placeholder_Public_addressN>` in the unified
encrypted vault. The example below describes only this older package.

A framework-free TypeScript package that converts session-scoped placeholders such as
`<Placeholder_Contact_name1>` and `<Placeholder_Number1>` into opaque `<ResolvedN>` placeholders. Raw values
remain available only through the trusted execution API.

The package has no Input Guardrails, MCP, or agent-framework dependency. Integration
is through the `ResolveStore` interface.

## Install and verify

```bash
npm install
npm run typecheck
npm test
npm run build
```

Node.js 24 or later is required by the included `node:sqlite` reference store.

## Example

```ts
import {
  Category,
  PhonebookProvider,
  ResolveTool,
  SQLiteResolveStore,
  Source,
} from "@e2/session-resolve-tool";

const store = new SQLiteResolveStore("resolve.db");
store.seedPlaceholder({
  userId: "u1",
  sessionId: "s1",
  source: Source.USER,
  placeholderName: "<Placeholder_Contact_name1>",
  placeholderValue: "Aryan",
  category: Category.CONTACT_NAME,
  createdAt: new Date(),
});

const resolver = new ResolveTool(store, {
  providers: [new PhonebookProvider({
    u1: { Aryan: "0x1111111111111111111111111111111111111111" },
  })],
});

const response = await resolver.call({
  placeholder: "<Placeholder_Contact_name1>",
  tag: Category.CONTACT_NAME,
}, {
  userId: "u1",
  sessionId: "s1",
  source: Source.USER,
});

// response.resolvedPlaceholder === "<Resolved1>"
```

The tool resolves exactly one placeholder per call. It never accepts or rewrites a
prompt. `userId`, `sessionId`, and `source` are trusted host context, not tool
arguments supplied by the model.

`lookupForExecution()` is a trusted host API. Never register it as an LLM-callable
tool.

## Providers

- **`PhonebookProvider`**: User-scoped contact address book mapping names (case-insensitive) to verified Ethereum addresses.
- **`WalletNameProvider`**: Maps aliases to contacts or Ethereum names.
- **`EnsProvider`**: Real on-chain ENS resolution powered by `viem`:
  - Defaults to Ethereum mainnet via public RPC or `ETHEREUM_MAINNET_RPC_URL` / `MAINNET_RPC_URL` / `ETH_RPC_URL` environment variables.
  - Normalizes names with ENSIP-15/UTS-46 standard via `viem/ens` (`normalize`).
  - Accepts `EnsProviderOptions` (`rpcUrl`, `client`, `timeoutMs`, `retryCount`) or a custom `lookup` function for testing.
  - Fails closed safely (returns `null`) on network timeouts, malformed labels, or unassigned ENS names.

See [architecture](docs/architecture.md), [database contract](docs/database.md), and
[testing](docs/testing.md).

