// orchestrator-wrapper.ts – thin wrapper that supplies the built‑txn array
import { getBuiltTxns, clearBuiltTxns } from "./state.js";

export type ToolCaller = (toolName: string, args: Record<string, unknown>) => Promise<any>;

export async function runSimulationAndExecute(
  callTool: ToolCaller,
  opts: {
    simulate: boolean;
    otherArgs?: Record<string, unknown>;
  }
): Promise<any> {
  const steps = getBuiltTxns(); // <-- use the in‑memory list

  const args = { ...(opts.otherArgs ?? {}), steps };

  if (opts.simulate) {
    const simResult = await callTool("simulate_transaction", args);
    if (simResult?.status !== "simulation_passed") {
      // Failure – wipe the array so the next LLM iteration starts fresh
      clearBuiltTxns();
      return simResult; // propagate failure back to the agent loop
    }
    // Success – keep the array and fall through to execution
    return await callTool("execute", args);
  }

  // Direct execution without a prior dry‑run (fallback)
  return await callTool("execute", args);
}
