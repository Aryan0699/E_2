// registry.ts
// Every tool the server exposes. To add a tool, add one defineTool(...) entry.

import { defineTool, type ToolDef } from "./define_tool.js";
import { buildTxn, BuildTxnSchema } from "./tools/build_txn.js";
import { buildSmartTxn, BuildSmartTxnSchema } from "./tools/build_smart_txn.js";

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
];
