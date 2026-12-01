import { decodeFunctionData, erc20Abi, parseAbi, type Hex } from 'viem';
import type { ExecutionStepStatus, ExecutionTicketStatus } from '../domain/execution-ticket.js';
import { execute, query, queryOne, transaction } from '../db/index.js';
import { SWAP_CONTRACTS, TOKENS } from '../mcp/mcp_tools/lookup_token.js';

/**
 * Read-only access to one user's transaction history.
 *
 * A "transaction" here is an execution ticket (execution_tickets): one checked request handed
 * to the user's wallet, with its on-chain steps (execution_ticket_steps: tx hash, block, status).
 *
 * Ownership: every query is matched on user_id, which the caller takes from the login, so one
 * user can never read another's rows. Filters are optional and combine with AND.
 *
 * Both reads run in one database transaction so the tickets and their steps are a consistent
 * snapshot (a step written between the two reads cannot appear for a ticket missing its status).
 */

export interface ListTransactionsInput {
  /** The logged-in user (lowercase wallet address). Always required. */
  readonly userId: string;
  /** Only this chat's transactions (execution_tickets.session_id). */
  readonly sessionId?: string | undefined;
  /** Only transactions created at exactly this time (unix milliseconds, execution_tickets.created_at). */
  readonly timestamp?: number | undefined;
  /** At most this many, newest first. The controller checks the range (1..200). */
  readonly limit: number;
}

export interface TransactionStep {
  readonly stepIndex: number;
  readonly txHash: string | null;
  readonly status: ExecutionStepStatus;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TransactionRecord {
  readonly ticketId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: ExecutionTicketStatus;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly intentHash: string;
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  /** The model's short label ("Send 0.05 ETH to <Contact_1>"), sanitized; null for older tickets. */
  readonly title: string | null;
  /** Symbols for registered assets, or chain-qualified contract addresses for other tokens. */
  readonly assets: readonly string[];
  /** The transactions the wallet sent, in step order. Empty until the first one is submitted. */
  readonly steps: readonly TransactionStep[];
}

export interface TransactionHistoryRepository {
  listForUser(input: ListTransactionsInput): TransactionRecord[];
  /** Deletes one finished ticket and its records; placeholders and Autopay records are kept. */
  deleteForUser(userId: string, ticketId: string): DeleteTicketResult;
}

/** 'active' when the ticket is still awaiting approval, approved, executing, or a step is mid-send. */
export type DeleteTicketResult = 'deleted' | 'not_found' | 'active';

const ACTIVE_TICKET = new Set(['awaiting_approval', 'approved', 'executing']);
const ACTIVE_STEP = new Set(['claiming', 'signing', 'submitted']);

interface TicketRow {
  id: string;
  session_id: string;
  request_id: string;
  status: TransactionRecord['status'];
  chain_id: number;
  account_type: string;
  account_address: string;
  intent_hash: string;
  step_count: number;
  executed_steps: number;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  title: string | null;
}

interface StepRow {
  ticket_id: string;
  step_index: number;
  tx_hash: string | null;
  chain_id: number;
  to_address: string;
  value: string;
  data: string | null;
  status: TransactionStep['status'];
  block_number: string | null;
  nonce: number | null;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
}

// A filter left as NULL matches everything, so one statement covers every combination.
// id breaks ties between tickets created in the same millisecond, so the order is stable.
const LIST_TICKETS = `
  SELECT ref.execution_id AS id,
         ref.session_id,
         r.request_id,
         ref.execution_status AS status,
         CAST(json_extract(r.final_json, '$.handoff.chainId') AS INTEGER) AS chain_id,
         json_extract(r.final_json, '$.handoff.account.type') AS account_type,
         json_extract(r.final_json, '$.handoff.account.address') AS account_address,
         r.intent_hash,
         ref.step_count,
         ref.executed_steps,
         ref.reason_code,
         ref.created_at,
         ref.updated_at,
         tt.title,
         ref.expires_at
    FROM (
      SELECT execution_id, session_id, user_id, execution_status, step_count, executed_steps, reason_code, created_at, updated_at, expires_at
        FROM execution_trxn_reference
       GROUP BY execution_id
    ) ref
    JOIN simulation_results r ON r.id = ref.execution_id
    LEFT JOIN ticket_titles tt ON tt.ticket_id = ref.execution_id AND tt.user_id = ref.user_id
   WHERE ref.user_id = @userId
     AND (@sessionId IS NULL OR ref.session_id = @sessionId)
     AND (@timestamp IS NULL OR ref.created_at = @timestamp)
   ORDER BY ref.created_at DESC, ref.execution_id DESC
   LIMIT @limit`;

// Ticket ids are passed as one JSON array, so the statement does not change with the page size.
const LIST_STEPS = `
  SELECT ref.execution_id AS ticket_id,
         ref.step_index,
         s.chain_id,
         s.to_address,
         s.value,
         s.data,
         s.tx_hash,
         s.status,
         s.block_number,
         s.nonce,
         s.reason_code,
         s.created_at,
         s.updated_at
    FROM execution_trxn_reference ref
    JOIN trxn_status s ON s.id = ref.trxn_id
   WHERE ref.execution_id IN (SELECT value FROM json_each(@ticketIds))
   ORDER BY ref.execution_id, ref.step_index`;

const SWAP_ABI = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
]);
const tokenAssets = new Map(TOKENS.map((token) => [`${token.chainId}:${token.address.toLowerCase()}`, token.symbol]));
const swapRouters = new Set(SWAP_CONTRACTS.filter((entry) => entry.symbol === 'SWAPROUTER02')
  .map((entry) => `${entry.chainId}:${entry.address.toLowerCase()}`));

function collectAssets(assets: Set<string>, step: StepRow): void {
  const native = /^(?:[1-9][0-9]*|0x0*[1-9a-f][0-9a-f]*)$/i.test(step.value);
  if (native) assets.add('ETH');
  const addToken = (address: string) => {
    const key = `${step.chain_id}:${address.toLowerCase()}`;
    assets.add(tokenAssets.get(key) ?? key);
  };
  if (step.data && /^0xa9059cbb[0-9a-f]{128}$/i.test(step.data)) {
    addToken(step.to_address);
  } else if (step.data && swapRouters.has(`${step.chain_id}:${step.to_address.toLowerCase()}`)) {
    try {
      const { args: [swap] } = decodeFunctionData({ abi: SWAP_ABI, data: step.data as Hex });
      if (!native) addToken(swap.tokenIn);
      addToken(swap.tokenOut);
    } catch { /* Other router calls do not identify a supported swap. */ }
  }
}

/**
 * Removes a ticket from the steps (execution_trxn_reference), status (trxn_status), execution
 * (execution_ticket_snapshots, execution_wallet_claims, ticket_titles), simulation
 * (simulation_results) and intent (transaction_attempts) tables in one SQL transaction.
 * The vault's placeholders, reference origins, chat trace and Autopay records are not touched.
 * The user chose this knowingly: spending-limit totals read these tables, so a deleted
 * transaction no longer counts toward daily or monthly limits.
 */
function deleteForUser(userId: string, ticketId: string): DeleteTicketResult {
  return transaction(() => {
    const owner = queryOne<{ user_id: string }>('SELECT user_id FROM simulation_results WHERE id = ?', [ticketId]);
    if (!owner || owner.user_id !== userId) return 'not_found';
    const steps = query<{ trxn_id: string; execution_status: string; status: string }>(
      `SELECT ref.trxn_id, ref.execution_status, t.status
         FROM execution_trxn_reference ref JOIN trxn_status t ON t.id = ref.trxn_id
        WHERE ref.execution_id = ? AND ref.user_id = ?`,
      [ticketId, userId],
    );
    if (steps.some((step) => ACTIVE_TICKET.has(step.execution_status) || ACTIVE_STEP.has(step.status))) return 'active';
    execute('DELETE FROM execution_wallet_claims WHERE execution_id = ?', [ticketId]);
    execute('DELETE FROM execution_ticket_snapshots WHERE execution_id = ?', [ticketId]);
    execute('DELETE FROM ticket_titles WHERE ticket_id = ? AND user_id = ?', [ticketId, userId]);
    execute('DELETE FROM transaction_attempts WHERE simulation_id = ? AND user_id = ?', [ticketId, userId]);
    execute('DELETE FROM execution_trxn_reference WHERE execution_id = ? AND user_id = ?', [ticketId, userId]);
    for (const step of steps) execute('DELETE FROM trxn_status WHERE id = ?', [step.trxn_id]);
    execute('DELETE FROM simulation_results WHERE id = ? AND user_id = ?', [ticketId, userId]);
    return 'deleted';
  });
}

export const transactionHistoryRepository: TransactionHistoryRepository = {
  deleteForUser,
  listForUser({ userId, sessionId, timestamp, limit }) {
    return transaction((): TransactionRecord[] => {
      const tickets = query<TicketRow>(LIST_TICKETS, {
        userId,
        sessionId: sessionId ?? null,
        timestamp: timestamp ?? null,
        limit,
      });
      if (tickets.length === 0) return [];

      const steps = query<StepRow>(LIST_STEPS, { ticketIds: JSON.stringify(tickets.map((t) => t.id)) });
      const stepsByTicket = new Map<string, TransactionStep[]>();
      const assetsByTicket = new Map<string, Set<string>>();
      for (const s of steps) {
        const assets = assetsByTicket.get(s.ticket_id) ?? new Set<string>();
        collectAssets(assets, s);
        assetsByTicket.set(s.ticket_id, assets);
        if (s.tx_hash === null && !['awaiting_wallet', 'skipped', 'failed'].includes(s.status)) continue;
        const list = stepsByTicket.get(s.ticket_id) ?? [];
        list.push({
          stepIndex: s.step_index,
          txHash: s.tx_hash,
          status: s.status,
          blockNumber: s.block_number,
          nonce: s.nonce,
          reasonCode: s.reason_code,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
        });
        stepsByTicket.set(s.ticket_id, list);
      }

      return tickets.map((t) => ({
        ticketId: t.id,
        sessionId: t.session_id,
        requestId: t.request_id,
        status: t.status,
        chainId: t.chain_id,
        account: { type: t.account_type, address: t.account_address },
        intentHash: t.intent_hash,
        stepCount: t.step_count,
        executedSteps: t.executed_steps,
        reasonCode: t.reason_code,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
        expiresAt: t.expires_at,
        title: t.title ?? null,
        assets: [...(assetsByTicket.get(t.id) ?? [])],
        steps: stepsByTicket.get(t.id) ?? [],
      }));
    });
  },
};

/** Recent approval candidates from confirmed app transactions; current allowances are read separately. */
export function listRecordedApprovals(userId: string, account: string, chainId: number) {
  const rows = query<{ token: string; data: string }>(`
    SELECT DISTINCT json_extract(req.value, '$.to') AS token,
                    json_extract(req.value, '$.data') AS data
      FROM execution_trxn_reference ref
      JOIN simulation_results r ON r.id = ref.execution_id
      JOIN trxn_status status ON status.id = ref.trxn_id
      JOIN json_each(r.final_json, '$.handoff.transactionRequests') req
        ON CAST(json_extract(req.value, '$.stepIndex') AS INTEGER) = ref.step_index
     WHERE ref.user_id = ?
       AND lower(json_extract(r.final_json, '$.handoff.account.address')) = lower(?)
       AND CAST(json_extract(r.final_json, '$.handoff.chainId') AS INTEGER) = ?
       AND status.status = 'confirmed'
       AND lower(substr(json_extract(req.value, '$.data'), 1, 10)) = '0x095ea7b3'
     ORDER BY ref.created_at DESC LIMIT 500
  `, [userId, account, chainId]);
  const pairs = new Map<string, { token: string; spender: string }>();
  for (const row of rows) {
    try {
      const decoded = decodeFunctionData({ abi: erc20Abi, data: row.data as Hex });
      if (decoded.functionName !== 'approve') continue;
      const token = row.token.toLowerCase();
      const spender = decoded.args[0].toLowerCase();
      pairs.set(token + spender, { token, spender });
    } catch {
      // Older or malformed records cannot establish an ERC-20 approval.
    }
  }
  return [...pairs.values()];
}
