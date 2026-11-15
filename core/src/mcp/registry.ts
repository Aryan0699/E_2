// registry.ts
// Every tool the server exposes. To add a tool, add one defineTool(...) entry.

import { defineTool, type ToolDef } from "./define_tool.js";
import { buildTxn, BuildTxnSchema } from "./mcp_tools/build_txn.js";
import { buildSmartTxn, BuildSmartTxnSchema } from "./mcp_tools/build_smart_txn.js";
import { getSolCode, GetSolCodeSchema } from "./mcp_tools/get_sol_code.js";
import { resolveMcp, ResolveMcpSchema } from "./mcp_tools/resolve.js";

export const tools: ToolDef[] = [
  defineTool({
    name: "build_txn",
    description:
      "Builds an unsigned Ethereum transaction object for a native ETH transfer. " +
      "Use when the user wants to send ETH to a recipient. 'to' is a 0x address or a " +
      "registered reference name. Returns JSON with 'to' and 'value' (hex wei). " +
      "Does not sign or broadcast; the user confirms in their wallet.",
    inputSchema: BuildTxnSchema.shape,
    handler: buildTxn,
  }),
  defineTool({
    name: "build_smart_txn",
    description:
      "Builds an unsigned Ethereum transaction that calls a smart contract function. " +
      "First call get_abi for the exact function name and types, then pass them here " +
      "with the argument values. 'to' is a 0x address or a registered reference. " +
      "Returns JSON with 'to', 'data' and 'value'. Do NOT use for plain ETH transfers. " +
      "Does not sign or broadcast.",
    inputSchema: BuildSmartTxnSchema.shape,
    handler: buildSmartTxn,
  }),
  defineTool({
    name: "get_sol_code",
    description:
      "Fetches the verified Solidity source code of a contract from Etherscan. " +
      "contract_address is a 0x address or a registered reference name. " +
      "Pass function_name to get just that function (all overloads); omit it for the full source. " +
      "chain_id defaults to 1 (Ethereum). If the contract is a proxy, the implementation's " +
      "source is fetched too and shown first. Read-only.",
    inputSchema: GetSolCodeSchema.shape,
    handler: getSolCode,
  }),
  defineTool({
    name: "resolve",
    description:
      "Resolves one typed, session-scoped placeholder into an opaque <ResolvedN> placeholder. " +
      "The authenticated user, session, and source are supplied by the trusted host. " +
      "Raw resolved values are never returned to the model.",
    inputSchema: ResolveMcpSchema.shape,
    handler: resolveMcp,
  }),
];
