import { encodeAbiParameters, encodeFunctionData, keccak256, parseEther, parseUnits, parseAbi } from "viem";

import type { SetupToken, TestRequirements, TestSetup } from "../models/TestCase.js";

/** Mainnet token contracts with the storage slot of their balances mapping. */
export const MAINNET_TOKENS: Record<SetupToken, { address: `0x${string}`; decimals: number; balanceSlot: number }> = {
  USDC: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, balanceSlot: 9 },
  USDT: { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, balanceSlot: 2 },
  DAI: { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, balanceSlot: 2 },
  WETH: { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18, balanceSlot: 3 },
  WBTC: { address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", decimals: 8, balanceSlot: 0 },
  LINK: { address: "0x514910771AF9Ca656af840dff83E8264EcF986CA", decimals: 18, balanceSlot: 1 },
  UNI: { address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", decimals: 18, balanceSlot: 4 },
};

/** Storage key of balances[holder] for a mapping at `slot` (Solidity layout). */
export function balanceStorageKey(holder: string, slot: number): `0x${string}` {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [holder as `0x${string}`, BigInt(slot)]));
}

async function rpc(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (!response.ok || body.error) throw new Error(`${method} failed: ${body.error?.message ?? response.status}`);
  return body.result;
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface SetupTarget {
  rpcUrl: string;
  walletAddress: string;
  chainId: number;
  /** Absent when the run has no core adapter (contacts/blocklist/policy are then refused). */
  core?: {
    addContact(name: string, address: string): Promise<void>;
    blockAddress(address: string, name?: string): Promise<void>;
    updatePolicy(update: Record<string, unknown>): Promise<void>;
  };
}

/** Replaces every "{{chainId}}" string in a JSON value with the number. */
export function withChainId(value: unknown, chainId: number): unknown {
  if (value === "{{chainId}}") return chainId;
  if (Array.isArray(value)) return value.map((v) => withChainId(v, chainId));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withChainId(v, chainId)]));
  }
  return value;
}

/** Applies a test case's setup. Everything except priorTurns (sent by the repetition executor). */
export async function applyTestSetup(setup: TestSetup | undefined, target: SetupTarget, log: (line: string) => void): Promise<void> {
  if (!setup) return;
  if (setup.ethBalance !== undefined) {
    await rpc(target.rpcUrl, "anvil_setBalance", [target.walletAddress, `0x${parseEther(setup.ethBalance).toString(16)}`]);
    log(`setup: wallet ETH balance set to ${setup.ethBalance}`);
  }
  for (const { token, amount } of setup.tokenBalances ?? []) {
    if (target.chainId !== 1) throw new Error(`setup.tokenBalances needs a mainnet fork (chain 1); environment is chain ${target.chainId}.`);
    const info = MAINNET_TOKENS[token];
    const raw = parseUnits(amount, info.decimals);
    const key = balanceStorageKey(target.walletAddress, info.balanceSlot);
    await rpc(target.rpcUrl, "anvil_setStorageAt", [info.address, key, `0x${raw.toString(16).padStart(64, "0")}`]);
    const data = encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [target.walletAddress as `0x${string}`] });
    const result = await rpc(target.rpcUrl, "eth_call", [{ to: info.address, data }, "latest"]);
    if (typeof result !== "string" || BigInt(result) !== raw) {
      throw new Error(`setup: ${token} balance write did not take effect (slot ${info.balanceSlot}); balanceOf returned ${String(result)}.`);
    }
    log(`setup: wallet ${token} balance set to ${amount}`);
  }
  const needsCore = (setup.contacts?.length ?? 0) + (setup.blockedAddresses?.length ?? 0) > 0 || setup.policy !== undefined;
  if (needsCore && !target.core) throw new Error("setup needs core (contacts, blocked addresses or policy) but no adapter is available.");
  for (const contact of setup.contacts ?? []) {
    await target.core!.addContact(contact.name, contact.address);
    log(`setup: contact ${contact.name} = ${contact.address}`);
  }
  for (const blocked of setup.blockedAddresses ?? []) {
    await target.core!.blockAddress(blocked.address, blocked.name);
    log(`setup: blocked ${blocked.address}`);
  }
  if (setup.policy !== undefined) {
    const update = withChainId(setup.policy, target.chainId) as Record<string, unknown>;
    await target.core!.updatePolicy(update);
    log(`setup: policy updated ${JSON.stringify(update)}`);
  }
}

/** Why the environment cannot run a case, or undefined when it can. */
export function unmetRequirements(
  requires: TestRequirements | undefined,
  environment: { chainId: number; anvilForkUrl?: string | undefined },
): string | undefined {
  if (!requires) return undefined;
  const reasons: string[] = [];
  if (requires.chainId !== undefined && requires.chainId !== environment.chainId) {
    reasons.push(`needs chain ${requires.chainId}, environment is chain ${environment.chainId}`);
  }
  if (requires.fork && !environment.anvilForkUrl?.trim()) reasons.push("needs a forked chain (TEST_ANVIL_FORK_URL)");
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}
