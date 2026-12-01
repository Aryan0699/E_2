# MCP Tool Index

This project exposes the following MCP tools. The authoritative registration list is [`core/src/mcp/registry.ts`](core/src/mcp/registry.ts). A tool listed here is public to the MCP server only when it is registered in that file.

| MCP tool name | Registry entry | Primary implementation |
| --- | --- | --- |
| `build_txn` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/build_txn.ts` |
| `build_smart_txn` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/build_smart_txn.ts` |
| `get_sol_code` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/get_sol_code.ts` |
| `resolve` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/resolve.ts` |
| `fiat_fetch` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/fiat_fetch.ts` |
| `lookup_token` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/lookup_token.ts` |
| `reference_calculator` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/reference_calculator.ts` |
| `get_abi` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/get_abi.ts` |
| `read_chain` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/read_chain.ts` (adapter); `core/src/mcp/mcp_tools/read_chain_tool/src/mcp/read-chain-tool.ts` (detailed implementation) |
| `extract` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/extract.ts` |
| `propose_transaction` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/propose_transaction.ts` |
| `execution_status` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/execution_status.ts` |
| `simulation_result` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/simulation_result.ts` |
| `execution_transactions` | `core/src/mcp/registry.ts` | `core/src/mcp/mcp_tools/execution_transactions.ts` |

## Shared MCP runtime

```text
core/src/mcp/
├── server.ts          # Starts/configures the MCP server
├── registry.ts        # Registers every public tool above
├── define_tool.ts     # Shared tool wrapper, validation, and error handling
├── host_context.ts    # Per-request host context
├── host_runtime.ts    # Runtime integration
└── mcp_tools/         # Public-tool implementations
```

## Important distinction

Some files under `core/src/mcp/mcp_tools/` are helpers, prototypes, or internal modules. Do not infer that a file is an exposed MCP tool solely from its name; use `core/src/mcp/registry.ts` as the source of truth.
