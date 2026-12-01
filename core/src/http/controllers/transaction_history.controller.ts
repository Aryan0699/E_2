import { listRecordedApprovals } from '../../repositories/transaction-history.repository.js';
import { getPublicClient } from '../../mcp/mcp_tools/read_chain_tool/src/clients/viem-client.js';
import { erc20Abi, type Address } from 'viem';
import type { RequestHandler } from 'express';
import { HttpError } from '../errors.js';
import { z } from 'zod';
import type { TransactionHistoryRepository } from '../../repositories/transaction-history.repository.js';

/** How many transactions are returned when no limit is given, and the most that can be asked for. */
export const TRANSACTION_HISTORY_DEFAULT_LIMIT = 50;
export const TRANSACTION_HISTORY_MAX_LIMIT = 200;

/** Query-string numbers: digits only, so "12abc", "-1" or "1.5" is a 400, never silently rounded or ignored. */
const Digits = z.string().regex(/^\d{1,16}$/, 'must be a whole number').transform(Number);

/**
 * All filters are optional. A bad value (malformed session id, non-numeric timestamp, limit
 * outside 1..200) is a 400 through the shared error handler. Unknown parameters such as
 * ?userId=... are rejected too: the user id always comes from the login.
 */
const ListQuery = z
  .object({
    /** Only transactions from this chat. Same format as chat session ids elsewhere. */
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'must be a chat session id').optional(),
    /** Only transactions created at exactly this time (unix milliseconds, matches created_at). */
    timestamp: Digits.optional(),
    /** At most this many transactions, newest first. */
    limit: Digits.pipe(z.number().int().min(1).max(TRANSACTION_HISTORY_MAX_LIMIT)).optional(),
  })
  .strict();

export interface TransactionHistoryControllerDeps {
  readonly transactions: TransactionHistoryRepository;
  /** Restores a chat's placeholders for its owner; titles are returned as stored when absent. */
  readonly rehydrate?: (scope: { userId: string; chatSessionId: string }) => (text: string) => string;
}

export function createTransactionHistoryController({ transactions, rehydrate }: TransactionHistoryControllerDeps) {
  /** GET / → 200 { transactions: [...] } */
  const listTransactions: RequestHandler = (req, res) => {
    const query = ListQuery.parse(req.query);
    const userId = req.auth!.session.userId; // authenticate() runs first, so this is always set

    const items = transactions.listForUser({
      userId,
      sessionId: query.sessionId,
      timestamp: query.timestamp,
      limit: query.limit ?? TRANSACTION_HISTORY_DEFAULT_LIMIT,
    });

    // One rehydrator per chat: each ticket's title is restored with its own chat's values.
    const bySession = new Map<string, (text: string) => string>();
    const restore = (sessionId: string, title: string) => {
      if (!rehydrate) return title;
      let fn = bySession.get(sessionId);
      if (!fn) bySession.set(sessionId, fn = rehydrate({ userId, chatSessionId: sessionId }));
      return fn(title);
    };
    res.json({ transactions: items.map((item) => (item.title ? { ...item, title: restore(item.sessionId, item.title) } : item)) });
  };

  /** DELETE /:ticketId → 204. 404 when missing or not the caller's; 409 while it is still in progress. */
  const deleteTransaction: RequestHandler = (req, res) => {
    const { ticketId } = z.strictObject({ ticketId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/) }).parse(req.params);
    const result = transactions.deleteForUser(req.auth!.session.userId, ticketId);
    if (result === 'not_found') throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
    if (result === 'active') throw new HttpError(409, 'TRANSACTION_IN_PROGRESS', 'Decline or finish this transaction before deleting it');
    res.status(204).end();
  };

  const listApprovals: RequestHandler = async (req, res) => {
    z.strictObject({}).parse(req.query);
    const { userId, address, chainId } = req.auth!.session;
    const pairs = listRecordedApprovals(userId, address, chainId);
    if (pairs.length === 0) { res.json({ approvals: [], account: address, chainId }); return; }
    const client = getPublicClient(chainId);
    const approvals = [];
    // Bound each batch so one wallet cannot fan out an unbounded number of RPC calls.
    for (let start = 0; start < pairs.length; start += 8) {
      const batch = await Promise.all(pairs.slice(start, start + 8).map(async ({ token, spender }) => {
        const contract = { address: token as Address, abi: erc20Abi };
        const [allowance, symbol, decimals] = await Promise.allSettled([
          client.readContract({ ...contract, functionName: 'allowance', args: [address as Address, spender as Address] }),
          client.readContract({ ...contract, functionName: 'symbol' }),
          client.readContract({ ...contract, functionName: 'decimals' }),
        ]);
        return {
          token, spender, chainId,
          allowance: allowance.status === 'fulfilled' ? allowance.value.toString() : null,
          symbol: symbol.status === 'fulfilled' ? symbol.value.slice(0, 32) : null,
          decimals: decimals.status === 'fulfilled' ? decimals.value : null,
        };
      }));
      approvals.push(...batch);
    }
    res.json({ approvals, account: address, chainId });
  };

  return { listTransactions, listApprovals, deleteTransaction };
}
