import { query } from '../db/index.js';
import type { TransactionHistoryReader } from './policy-usage.repository.js';
import { z } from 'zod';

const TokenSpendingSchema = z.record(z.string().regex(/^0x[0-9a-f]{40}$/), z.string().regex(/^(0|[1-9][0-9]*)$/));

interface SpendingRow {
  readonly value: string;
  readonly to_address: string;
  readonly data: string | null;
  readonly step_index: number;
  readonly requests_json: string | null;
  readonly intent_steps_json: string | null;
  readonly kept_steps_json: string | null;
  readonly token_spending_json: string | null;
}

function total(input: {
  readonly userId: string;
  readonly walletAddress?: string;
  readonly chainId: number;
  readonly asset: string;
  readonly fromNs: bigint;
  readonly toNs: bigint;
}): bigint {
  // Execution timestamps are milliseconds; policy windows are supplied in nanoseconds.
  const rows = query<SpendingRow>(
    `SELECT t.value, t.to_address, t.data, t.token_spending_json, ref.step_index,
            json_extract(r.final_json, '$.handoff.transactionRequests') AS requests_json,
            json_extract(r.final_json, '$.resolvedIntent.steps') AS intent_steps_json,
            json_extract(r.final_json, '$.handoff.plan.keptSteps') AS kept_steps_json
       FROM trxn_status t
       JOIN execution_trxn_reference ref ON ref.trxn_id = t.id
       JOIN simulation_results r ON r.id = ref.execution_id
      WHERE ref.user_id = ? AND t.chain_id = ? AND t.status = 'confirmed'
        AND t.updated_at >= ? AND t.updated_at <= ?
        AND (? IS NULL OR lower(json_extract(r.final_json, '$.handoff.account.address')) = ?)`,
    [input.userId, input.chainId, Number(input.fromNs / 1_000_000n), Number(input.toNs / 1_000_000n),
      input.walletAddress?.toLowerCase() ?? null, input.walletAddress?.toLowerCase() ?? null],
  );
  let sum = 0n;
  for (const row of rows) {
    // Migration 24 saved older confirmed steps with value='0' and no calldata.
    // Their original request remains in the encrypted run's handoff JSON.
    let value = row.value;
    let to = row.to_address;
    let data = row.data;
    if (value === '0' && data === null) {
      if (!row.requests_json) throw new Error('Confirmed transfer details are unavailable');
      const requests = JSON.parse(row.requests_json) as unknown;
      const request = Array.isArray(requests) ? requests[row.step_index - 1] as { value?: unknown; to?: unknown; data?: unknown } | undefined : undefined;
      if (typeof request?.value !== 'string' || typeof request.to !== 'string') throw new Error('Confirmed transfer details are invalid');
      value = request.value;
      to = request.to;
      data = typeof request.data === 'string' ? request.data : null;
    }
    if (input.asset === 'native') {
      if (value !== '0') sum += BigInt(value);
      continue;
    }
    if (row.token_spending_json !== null) {
      const spending = TokenSpendingSchema.parse(JSON.parse(row.token_spending_json));
      const amount = spending[input.asset.toLowerCase()];
      if (amount !== undefined) {
        sum += BigInt(amount);
        continue;
      }
    } else {
      // Backward compatibility for old direct transfers only. Never infer a tagged ceiling as actual spending,
      // even if the call happens to have a transfer selector. Compacted indexes map through keptSteps.
      const steps = row.intent_steps_json ? JSON.parse(row.intent_steps_json) : [];
      const kept = row.kept_steps_json ? JSON.parse(row.kept_steps_json) : null;
      const originalIndex = kept?.[row.step_index - 1] ?? row.step_index;
      const hasCeiling = steps[originalIndex - 1]?.call?.parameter_tags?.includes('maximum_amount_transferred');
      if (!hasCeiling && to.toLowerCase() === input.asset.toLowerCase() && data && /^0xa9059cbb[0-9a-fA-F]{128}$/.test(data)) {
        sum += BigInt(`0x${data.slice(74, 138)}`);
        continue;
      }
    }
    if (data && data !== '0x') {
      // Unknown is skipped under best-effort policy, not asserted to be zero. stdout belongs to MCP.
      console.error('[policy] not_evaluated | check=historical_token_spending reason=receipt_token_evidence_unavailable');
    }
  }
  return sum;
}

/** Confirmed on-chain transfers only. The current execution tables store millisecond timestamps. */
export const transactionSpendingRepository: TransactionHistoryReader = {
  sumSince: (input) => total(input),
  sumAcrossWalletsSince: (input) => total(input),
};
