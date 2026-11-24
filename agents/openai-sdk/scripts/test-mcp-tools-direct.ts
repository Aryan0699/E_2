// Test direct MCP tool calls to simulate_transaction, propose_transaction, execution_status, execution_transactions, simulation_result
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

  const simulationId = simParsed.simulationId;

  console.log("\n--- TEST 2: simulation_result ---");
  const lookupResult = await mcpServer.callTool("simulation_result", { simulationId });
  const lookupContent = Array.isArray(lookupResult) ? lookupResult[0] : (lookupResult as any).content[0];
  console.log("simulation_result:", JSON.parse(lookupContent.text));

  console.log("\n--- TEST 3: propose_transaction ---");
  const propArgs = {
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

  const propResult = await mcpServer.callTool("propose_transaction", propArgs);
  console.log("propose_transaction raw result:", JSON.stringify(propResult, null, 2));
  const propContent = Array.isArray(propResult) ? propResult[0] : (propResult as any).content[0];
  const propParsed = JSON.parse(propContent.text);
  console.log("propose_transaction parsed:", propParsed);

  const ticketId = propParsed.ticketId;

  console.log("\n--- TEST 4: execution_status ---");
  const statusResult = await mcpServer.callTool("execution_status", { ticketId });
  const statusContent = Array.isArray(statusResult) ? statusResult[0] : (statusResult as any).content[0];
  console.log("execution_status:", JSON.parse(statusContent.text));

  console.log("\n--- TEST 5: execution_transactions ---");
  const trxnResult = await mcpServer.callTool("execution_transactions", { ticketId });
  const trxnContent = Array.isArray(trxnResult) ? trxnResult[0] : (trxnResult as any).content[0];
  console.log("execution_transactions:", JSON.parse(trxnContent.text));

  console.log("\nAll direct MCP tool calls succeeded!");
} finally {
  await tools.close();
}
