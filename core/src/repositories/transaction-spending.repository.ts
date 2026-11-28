import { query } from '../db/index.js';
import type { TransactionHistoryReader } from './policy-usage.repository.js';
import { ContractCallStepSchema } from '../domain/execution-intent.js';
import { analyzeTaggedCall } from '../policy/tagged-call.js';

interface SpendingRow {
  readonly value: string;
  readonly to_address: string;
  readonly data: string | null;
  readonly step_index: number;
  readonly requests_json: string | null;
  readonly intent_steps_json: string | null;
  readonly kept_steps_json: string | null;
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
    `SELECT t.value, t.to_address, t.data, ref.step_index,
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
    } else if (to.toLowerCase() === input.asset.toLowerCase() && data && /^0xa9059cbb[0-9a-fA-F]{128}$/.test(data)) {
      sum += BigInt(`0x${data.slice(74, 138)}`);
    } else if (row.intent_steps_json) {
      // The original intent retains annotations; map compacted execution indexes back through dropped steps.
      const steps = JSON.parse(row.intent_steps_json);
      const kept = row.kept_steps_json ? JSON.parse(row.kept_steps_json) : null;
      const originalIndex = kept?.[row.step_index - 1] ?? row.step_index;
      const raw = steps[originalIndex - 1];
      if (raw?.kind !== 'contract_call') continue;
      const step = ContractCallStepSchema.parse(raw);
      if (step.to.toLowerCase() !== to.toLowerCase() || step.data.toLowerCase() !== data?.toLowerCase() || step.value !== value) {
        throw new Error('Stored call annotations do not match confirmed transaction');
      }
      const analysis = analyzeTaggedCall(step);
      for (const spending of analysis.spending) {
        if (spending.asset.token.toLowerCase() === input.asset.toLowerCase()) sum += BigInt(spending.amount);
      }
      if (analysis.skipped.some((s) => s.check === 'spending_limits')) {
        // stderr: stdout belongs to the MCP transport when this reader runs in the tool process.
        console.error('[policy] not_evaluated | check=historical_token_spending reason=incomplete_parameter_tags');
      }
    }
  }
  return sum;
}

/** Confirmed on-chain transfers only. The current execution tables store millisecond timestamps. */
export const transactionSpendingRepository: TransactionHistoryReader = {
  sumSince: (input) => total(input),
  sumAcrossWalletsSince: (input) => total(input),
};
