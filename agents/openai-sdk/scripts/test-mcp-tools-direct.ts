// Test direct dry-run simulation over MCP.
import { loadConfig } from "../src/config.js";
import { StdioToolProvider } from "../src/adapters/stdio-tool-provider.js";

const config = loadConfig();
const tools = new StdioToolProvider({
  ...config.mcp,
  env: {
    ...config.mcp.env,
    MCP_HOST_USER_ID: "test-user-direct",
    MCP_HOST_SESSION_ID: "test-session-direct",
    MCP_HOST_WALLET_ID: "test-wallet-direct",
    MCP_HOST_ACCOUNT_ADDRESS: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    MCP_HOST_ACCOUNT_TYPE: "eoa",
  },
});

await tools.connect();
try {
  const mcpServer = tools.servers()[0];

  console.log("\n--- TEST 1: simulate_transaction ---");
  const simArgs = {
    chainId: 11155111,
    account: { type: "eoa", address: "0xc2a3b81cbe2a94fc61fe6aed0dd49c0aad31b9cf" },
    steps: [
      {
        kind: "native_transfer",
        to: "0xd19a693b317719007842849c900fc484fd137ddb",
        value: "0.001", // 0.001 ETH as decimal string
      },
    ],
  };

  if (!mcpServer) throw new Error("No server");
  const simResult = await mcpServer.callTool("simulate_transaction", simArgs);
  console.log("simulate_transaction raw result:", JSON.stringify(simResult, null, 2));
  const simContent = Array.isArray(simResult) ? simResult[0] : (simResult as any).content[0];
  const simParsed = JSON.parse(simContent.text);
  console.log("simulate_transaction parsed:", simParsed);

  if (simParsed.ticketId) throw new Error("Direct simulations must not create a wallet ticket");

  console.log("\nAll direct MCP tool calls succeeded!");
} finally {
  await tools.close();
}
