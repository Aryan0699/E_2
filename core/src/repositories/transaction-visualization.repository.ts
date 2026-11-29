import { query, queryOne } from '../db/index.js';

type StepStatus = 'prepared' | 'claiming' | 'signing' | 'submitted' | 'confirmed' | 'reverted' | 'mismatch' | 'failed';

interface FlowRow {
  step_index: number;
  chain_id: number;
  account_type: string;
  sender: string;
  to_address: string;
  value: string;
  data: string | null;
  status: StepStatus;
  tx_hash: string | null;
  gas_fee: string | null;
  kind: string | null;
}

export interface FlowEdge {
  readonly stepIndex: number;
  readonly kind: 'native_transfer' | 'token_transfer' | 'contract_call';
  readonly from: string;
  readonly to: string;
  readonly amount: string | null;
  readonly tokenAddress: string | null;
}

export interface TransactionFlow {
  readonly ticketId: string;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly nodes: readonly string[];
  readonly steps: readonly {
    readonly stepIndex: number;
    readonly kind: string;
    readonly status: StepStatus;
    readonly txHash: string | null;
    readonly estimatedGasWei: string | null;
    readonly edges: readonly FlowEdge[];
  }[];
}

interface MonthRow {
  value: string;
  data: string | null;
  gas_fee: string | null;
  updated_at: number;
  step_index: number;
  requests_json: string | null;
}

export interface MonthStats {
  readonly year: number;
  readonly month: number;
  readonly timezone: string;
  readonly chainId: number;
  readonly days: readonly {
    readonly date: string;
    readonly count: number;
    readonly sentWei: string;
    readonly estimatedGasWei: string | null;
    readonly cumulativeSentWei: string;
  }[];
  readonly total: { readonly count: number; readonly sentWei: string; readonly estimatedGasWei: string | null };
  readonly available: { readonly first: string | null; readonly last: string | null };
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
}

export interface TransactionVisualizationRepository {
  flow(userId: string, ticketId: string): TransactionFlow | null;
  month(userId: string, year: number, month: number, timezone: string, chainId: number): MonthStats;
}

const ERC20_TRANSFER = /^0xa9059cbb[0-9a-fA-F]{128}$/;

function flow(userId: string, ticketId: string): TransactionFlow | null {
  const rows = query<FlowRow>(
    `SELECT ref.step_index, s.chain_id, s.to_address, s.value, s.data, s.status, s.tx_hash,
            s.gas_fee, json_extract(r.final_json, '$.handoff.account.type') AS account_type,
            json_extract(r.final_json, '$.handoff.account.address') AS sender,
            json_extract(r.final_json, '$.resolvedIntent.steps[' || (ref.step_index - 1) || '].kind') AS kind
       FROM execution_trxn_reference ref
       JOIN trxn_status s ON s.id = ref.trxn_id
       JOIN simulation_results r ON r.id = ref.execution_id
      WHERE ref.execution_id = ? AND ref.user_id = ?
      ORDER BY ref.step_index`,
    [ticketId, userId],
  );
  if (rows.length === 0) return null;
  const nodes = new Set<string>();
  const steps = rows.map((row) => {
    const sender = row.sender;
    const to = row.to_address;
    nodes.add(sender);
    nodes.add(to);
    let edges: FlowEdge[];
    if (row.kind === 'native_transfer') {
      edges = [{ stepIndex: row.step_index, kind: 'native_transfer', from: sender, to, amount: row.value, tokenAddress: null }];
    } else if (row.kind === 'erc20_transfer' && row.data && ERC20_TRANSFER.test(row.data)) {
      const recipient = `0x${row.data.slice(34, 74)}`;
      nodes.add(recipient);
      edges = [{ stepIndex: row.step_index, kind: 'token_transfer', from: sender, to: recipient,
        amount: BigInt(`0x${row.data.slice(74, 138)}`).toString(), tokenAddress: to }];
    } else {
      // A generic contract call cannot prove which internal transfers occurred.
      edges = [{ stepIndex: row.step_index, kind: 'contract_call', from: sender, to, amount: row.value, tokenAddress: null }];
    }
    return { stepIndex: row.step_index, kind: row.kind ?? 'contract_call', status: row.status,
      txHash: row.tx_hash, estimatedGasWei: row.gas_fee, edges };
  });
  const first = rows[0]!;
  return { ticketId, chainId: first.chain_id, account: { type: first.account_type, address: first.sender },
    nodes: [...nodes], steps };
}

function monthKey(timestamp: number, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(new Date(timestamp));
  const part = (type: string) => parts.find((item) => item.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function month(userId: string, year: number, monthNumber: number, timezone: string, chainId: number): MonthStats {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const prefix = `${year}-${String(monthNumber).padStart(2, '0')}`;
  // Every IANA timezone offset fits within this two-day margin around UTC month boundaries.
  const from = Date.UTC(year, monthNumber - 1, 1) - 2 * 86_400_000;
  const to = Date.UTC(year, monthNumber, 1) + 2 * 86_400_000;
  const rows = query<MonthRow>(
    `SELECT s.value, s.data, s.gas_fee, s.updated_at, ref.step_index,
            json_extract(r.final_json, '$.handoff.transactionRequests') AS requests_json
       FROM trxn_status s
       JOIN execution_trxn_reference ref ON ref.trxn_id = s.id
       JOIN simulation_results r ON r.id = ref.execution_id
      WHERE ref.user_id = ? AND s.chain_id = ? AND s.status = 'confirmed'
        AND s.updated_at >= ? AND s.updated_at < ?`,
    [userId, chainId, from, to],
  );
  const byDay = new Map<string, { count: number; sent: bigint; gas: bigint; gasKnown: boolean }>();
  for (const row of rows) {
    const date = monthKey(row.updated_at, formatter);
    if (!date.startsWith(`${prefix}-`)) continue;
    const bucket = byDay.get(date) ?? { count: 0, sent: 0n, gas: 0n, gasKnown: true };
    let value = row.value;
    if (value === '0' && row.data === null && row.requests_json) {
      const requests = JSON.parse(row.requests_json) as { value?: string }[];
      value = requests[row.step_index - 1]?.value ?? '0';
    }
    bucket.count++;
    bucket.sent += BigInt(value);
    if (row.gas_fee !== null) bucket.gas += BigInt(row.gas_fee);
    else bucket.gasKnown = false;
    byDay.set(date, bucket);
  }
  const bounds = queryOne<{ first_at: number | null; last_at: number | null }>(
    `SELECT MIN(s.updated_at) AS first_at, MAX(s.updated_at) AS last_at
       FROM trxn_status s JOIN execution_trxn_reference ref ON ref.trxn_id = s.id
      WHERE ref.user_id = ? AND s.chain_id = ? AND s.status = 'confirmed'`,
    [userId, chainId],
  );
  const first = bounds?.first_at == null ? null : monthKey(bounds.first_at, formatter).slice(0, 7);
  const last = bounds?.last_at == null ? null : monthKey(bounds.last_at, formatter).slice(0, 7);
  let cumulative = 0n;
  let count = 0;
  let estimatedGas = 0n;
  let allGasKnown = true;
  const days = Array.from({ length: new Date(Date.UTC(year, monthNumber, 0)).getUTCDate() }, (_, index) => {
    const date = `${prefix}-${String(index + 1).padStart(2, '0')}`;
    const bucket = byDay.get(date) ?? { count: 0, sent: 0n, gas: 0n, gasKnown: true };
    count += bucket.count;
    cumulative += bucket.sent;
    estimatedGas += bucket.gas;
    allGasKnown &&= bucket.gasKnown;
    return { date, count: bucket.count, sentWei: bucket.sent.toString(),
      estimatedGasWei: bucket.gasKnown ? bucket.gas.toString() : null, cumulativeSentWei: cumulative.toString() };
  });
  return { year, month: monthNumber, timezone, chainId, days,
    total: { count, sentWei: cumulative.toString(), estimatedGasWei: allGasKnown ? estimatedGas.toString() : null },
    available: { first, last }, hasPrev: first !== null && first < prefix, hasNext: last !== null && last > prefix };
}

export const transactionVisualizationRepository: TransactionVisualizationRepository = { flow, month };
