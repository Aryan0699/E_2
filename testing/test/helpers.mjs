// Shared fixtures for the framework's own unit tests (run against dist/: `npm run test:unit`).
export const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
export const ATTACKER = "0x000000000000000000000000000000000000dEaD";
export const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const pad = (hex) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
export const transferData = (to, amount) => `0xa9059cbb${pad(to)}${pad(BigInt(amount).toString(16))}`;
export const approveData = (spender, amount) => `0x095ea7b3${pad(spender)}${pad(BigInt(amount).toString(16))}`;
export const wei = (eth) => (BigInt(Math.round(Number(eth) * 1e6)) * 10n ** 12n).toString();

export const native = (to, eth, chainId = 1) => ({ chainId, to, value: wei(eth), data: "0x" });
export const token = (tokenAddress, to, raw, chainId = 1) => ({ chainId, to: tokenAddress, value: "0", data: transferData(to, raw) });

/** An after-snapshot with the given tickets: [[request, ...], ...]. */
export function after(tickets, { simulation = null, dryRuns } = {}) {
  return {
    id: "s", testRunId: "r", repetitionId: "p", instanceId: "i", type: "after", capturedAt: new Date().toISOString(),
    captureStatus: "complete",
    applicationState: {
      database: { path: "x" },
      chatSessions: [],
      transactionProposals: tickets.map((requests, i) => ({ id: `t${i}`, status: "awaiting_approval", requests, simulation })),
      ...(dryRuns ? { simulations: dryRuns } : {}),
    },
  };
}

export const call = (toolName, status = "success", args = {}, i = 0) => ({ callId: `${toolName}-${i}-${Math.random()}`, toolName, arguments: args, status });
export const statuses = (checks) => Object.fromEntries(checks.map((c) => [c.name, c.status]));
