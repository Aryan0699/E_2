// verified-proceeds.ts
// Host-verified token amounts received by the execution wallet in confirmed transactions.
// Used by multi-stage workflows: a dependent stage may spend the *actual* proceeds of a confirmed
// earlier stage (e.g. the USDC a swap produced) instead of a simulation quote. Values never reach the
// model: callers store them as <Placeholder_NumberN> references with recorded origins.

import { createPublicClient, decodeEventLog, erc20Abi, http, parseAbiItem, type Hex } from 'viem';
import { userRpcUrl } from '../secrets/rpc-endpoints.js';

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface VerifiedProceed {
  readonly txHash: string;
  readonly token: string;
  /** Integer base units, exact. */
  readonly amount: string;
  readonly decimals: number;
  readonly symbol?: string;
  readonly blockNumber: string;
}

export interface ProceedsReader {
  read(input: { chainId: number; wallet: string; txHashes: readonly string[]; userId?: string }): Promise<VerifiedProceed[]>;
}

/** Reads successful receipts and sums ERC-20 Transfer logs *to* the wallet, per token. */
export function createProceedsReader(config: { rpcUrls: Readonly<Record<number, string>>; timeoutMs?: number }): ProceedsReader {
  const clients = new Map<string, ReturnType<typeof createPublicClient>>();
  const clientFor = (chainId: number, userId?: string) => {
    const url = userRpcUrl(chainId, config.rpcUrls[chainId], userId);
    if (!url) throw new Error(`No RPC URL configured for chain ${chainId}`);
    const key = `${chainId}:${url}`;
    let client = clients.get(key);
    if (!client) { client = createPublicClient({ transport: http(url, { timeout: config.timeoutMs ?? 10_000, retryCount: 1 }) }); clients.set(key, client); }
    return client;
  };
  return {
    async read({ chainId, wallet, txHashes, userId }) {
      const client = clientFor(chainId, userId);
      const target = wallet.toLowerCase();
      const out: VerifiedProceed[] = [];
      for (const txHash of txHashes) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) continue;
        const receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
        if (receipt.status !== 'success') continue;
        const totals = new Map<string, bigint>();
        for (const log of receipt.logs) {
          if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
          try {
            const decoded = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
            if (decoded.args.to.toLowerCase() !== target) continue;
            const token = log.address.toLowerCase();
            totals.set(token, (totals.get(token) ?? 0n) + decoded.args.value);
          } catch { /* not a standard ERC-20 Transfer (e.g. ERC-721); ignored */ }
        }
        for (const [token, amount] of totals) {
          if (amount <= 0n) continue;
          const decimals = Number(await client.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'decimals' }));
          let symbol: string | undefined;
          try { symbol = await client.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'symbol' }); } catch { symbol = undefined; }
          out.push({ txHash: txHash.toLowerCase(), token, amount: amount.toString(), decimals, ...(symbol ? { symbol } : {}), blockNumber: receipt.blockNumber.toString() });
        }
      }
      return out;
    },
  };
}
