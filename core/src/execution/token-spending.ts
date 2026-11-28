import { decodeEventLog, parseAbiItem, type TransactionReceipt } from 'viem';

/** Atomic-unit net debits reported by ERC-20 Transfer events, keyed by token address. */
export type TokenSpending = Readonly<Record<string, string>>;

const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export function receiptTokenSpending(receipt: Pick<TransactionReceipt, 'logs'>, wallet: string): TokenSpending {
  const net = new Map<string, bigint>();
  const account = wallet.toLowerCase();
  for (const log of receipt.logs) {
    // ERC-721 has the same signature, but an indexed tokenId and no amount data.
    if (log.topics.length !== 3 || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    try {
      const { args } = decodeEventLog({ abi: [transfer], topics: log.topics, data: log.data });
      const outgoing = args.from.toLowerCase() === account;
      const incoming = args.to.toLowerCase() === account;
      if (!outgoing && !incoming) continue;
      const token = log.address.toLowerCase();
      net.set(token, (net.get(token) ?? 0n) + (outgoing ? args.value : 0n) - (incoming ? args.value : 0n));
    } catch {
      // Unrecognized events cannot establish spending.
    }
  }
  // Same-transaction refunds reduce spending; credits never cancel other transactions' debits.
  return Object.fromEntries([...net].map(([token, amount]) => [token, (amount > 0n ? amount : 0n).toString()]));
}
