// autopay.repository.ts
// SQL for the autopay tables. Ciphertext in, ciphertext out: nothing here can decrypt.
//
// Spending is double-entry: every change to a session's spent_wei is written in the same transaction as an
// append-only ledger row, so spent_wei can always be re-derived (and audited) from the ledger.

import { execute, query, queryOne, transaction } from '../db/index.js';
import {
  packSealed,
  unpackSealed,
  type KdfParams,
  type SessionKeyRecord,
  type WalletKeyRecord,
} from './autopay.crypto.js';
import type { AutopayReport } from './autopay.report.js';

export interface AutopayWalletRow {
  readonly id: string;
  readonly userId: string;
  readonly chainId: number;
  readonly address: `0x${string}`;
  readonly key: WalletKeyRecord;
  readonly createdAt: number;
  readonly archivedAt: number | null;
}

export interface AutopaySessionRow {
  readonly id: string;
  readonly walletId: string;
  readonly userId: string;
  readonly key: SessionKeyRecord;
  readonly nonceCounter: number;
  readonly budgetWei: bigint;
  readonly spentWei: bigint;
  readonly maxTxWei: bigint;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export type AutopayExecutionStatus = 'claimed' | 'sending' | 'sent' | 'succeeded' | 'failed';
export type AutopayResultStatus = AutopayReport['status'];

interface WalletDbRow {
  id: string; user_id: string; chain_id: number; address: string; enc_version: number; kek_id: string;
  kdf_json: string; wrap_salt: string; wrapped_dek: string; key_ciphertext: string; created_at: number; archived_at: number | null;
}
interface SessionDbRow {
  id: string; wallet_id: string; user_id: string; wrap_salt: string; wrapped_dek: string; nonce_counter: number;
  budget_wei: string; spent_wei: string; max_tx_wei: string; created_at: number; expires_at: number; revoked_at: number | null;
}

const toWallet = (row: WalletDbRow): AutopayWalletRow => ({
  id: row.id,
  userId: row.user_id,
  chainId: row.chain_id,
  address: row.address as `0x${string}`,
  key: {
    version: row.enc_version,
    kekId: row.kek_id,
    kdf: JSON.parse(row.kdf_json) as KdfParams,
    wrapSalt: Buffer.from(row.wrap_salt, 'base64url'),
    wrappedDek: unpackSealed(row.wrapped_dek),
    keyCiphertext: unpackSealed(row.key_ciphertext),
  },
  createdAt: row.created_at,
  archivedAt: row.archived_at,
});

const toSession = (row: SessionDbRow): AutopaySessionRow => ({
  id: row.id,
  walletId: row.wallet_id,
  userId: row.user_id,
  key: { wrapSalt: Buffer.from(row.wrap_salt, 'base64url'), wrappedDek: unpackSealed(row.wrapped_dek) },
  nonceCounter: row.nonce_counter,
  budgetWei: BigInt(row.budget_wei),
  spentWei: BigInt(row.spent_wei),
  maxTxWei: BigInt(row.max_tx_wei),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
});

/** Adds `delta` to the session's spent_wei and writes the ledger row, in the caller's transaction. */
function post(entry: {
  sessionId: string; ticketId: string; stepIndex: number; kind: 'reserve' | 'settle' | 'release'; delta: bigint;
  txHash?: string | undefined; now: number;
}): void {
  const row = queryOne<{ spent_wei: string }>(`SELECT spent_wei FROM autopay_sessions WHERE id = ?`, [entry.sessionId]);
  if (!row) throw new Error('autopay session missing');
  let spent = BigInt(row.spent_wei) + entry.delta;
  if (spent < 0n) spent = 0n;
  execute(`UPDATE autopay_sessions SET spent_wei = ? WHERE id = ?`, [spent.toString(), entry.sessionId]);
  execute(
    `INSERT INTO autopay_ledger (session_id, ticket_id, step_index, kind, amount_wei, tx_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [entry.sessionId, entry.ticketId, entry.stepIndex, entry.kind, entry.delta.toString(), entry.txHash ?? null, entry.now],
  );
}

export const autopayRepository = {
  insertWallet(input: { id: string; userId: string; chainId: number; address: `0x${string}`; key: WalletKeyRecord; now: number }): void {
    execute(
      `INSERT INTO autopay_wallets (id, user_id, chain_id, address, enc_version, kek_id, kdf_json, wrap_salt, wrapped_dek, key_ciphertext, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.userId, input.chainId, input.address.toLowerCase(), input.key.version, input.key.kekId,
        JSON.stringify(input.key.kdf), input.key.wrapSalt.toString('base64url'), packSealed(input.key.wrappedDek),
        packSealed(input.key.keyCiphertext), input.now,
      ],
    );
  },

  liveWallet(userId: string, chainId: number): AutopayWalletRow | undefined {
    const row = queryOne<WalletDbRow>(
      `SELECT * FROM autopay_wallets WHERE user_id = ? AND chain_id = ? AND archived_at IS NULL`,
      [userId, chainId],
    );
    return row ? toWallet(row) : undefined;
  },

  liveWallets(userId: string): AutopayWalletRow[] {
    return query<WalletDbRow>(`SELECT * FROM autopay_wallets WHERE user_id = ? AND archived_at IS NULL`, [userId]).map(toWallet);
  },

  walletById(id: string): AutopayWalletRow | undefined {
    const row = queryOne<WalletDbRow>(`SELECT * FROM autopay_wallets WHERE id = ?`, [id]);
    return row ? toWallet(row) : undefined;
  },

  walletByAddress(address: string): AutopayWalletRow | undefined {
    const row = queryOne<WalletDbRow>(`SELECT * FROM autopay_wallets WHERE address = ?`, [address.toLowerCase()]);
    return row ? toWallet(row) : undefined;
  },

  insertSession(input: {
    id: string; walletId: string; userId: string; key: SessionKeyRecord; budgetWei: bigint; maxTxWei: bigint;
    authSessionId: string; now: number; expiresAt: number;
  }): void {
    transaction(() => {
      execute(
        `UPDATE autopay_sessions SET revoked_at = ?, revoked_reason = 'replaced' WHERE wallet_id = ? AND revoked_at IS NULL`,
        [input.now, input.walletId],
      );
      execute(
        `INSERT INTO autopay_sessions (id, wallet_id, user_id, wrap_salt, wrapped_dek, budget_wei, max_tx_wei,
           enabled_by_auth_session, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.id, input.walletId, input.userId, input.key.wrapSalt.toString('base64url'), packSealed(input.key.wrappedDek),
          input.budgetWei.toString(), input.maxTxWei.toString(), input.authSessionId, input.now, input.expiresAt,
        ],
      );
    });
  },

  liveSession(walletId: string, now: number): AutopaySessionRow | undefined {
    const row = queryOne<SessionDbRow>(
      `SELECT * FROM autopay_sessions WHERE wallet_id = ? AND revoked_at IS NULL AND expires_at > ?`,
      [walletId, now],
    );
    return row ? toSession(row) : undefined;
  },

  sessionById(id: string): AutopaySessionRow | undefined {
    const row = queryOne<SessionDbRow>(`SELECT * FROM autopay_sessions WHERE id = ?`, [id]);
    return row ? toSession(row) : undefined;
  },

  revokeSessions(walletId: string, reason: string, now: number): number {
    return execute(
      `UPDATE autopay_sessions SET revoked_at = ?, revoked_reason = ? WHERE wallet_id = ? AND revoked_at IS NULL`,
      [now, reason, walletId],
    ).changes;
  },

  /**
   * Atomically: advance the session's nonce from `expectedCounter` (compare-and-set), reserve each step's amount in the
   * ledger, and claim the ticket. Writes nothing unless all of it fits.
   */
  claimExecution(input: {
    ticketId: string; sessionId: string; userId: string; expectedCounter: number; authMac: string;
    reservations: readonly { stepIndex: number; amountWei: bigint }[]; now: number;
  }): 'claimed' | 'already_claimed' | 'session_moved' | 'budget_exceeded' {
    return transaction(() => {
      if (queryOne(`SELECT 1 FROM autopay_executions WHERE ticket_id = ?`, [input.ticketId])) return 'already_claimed';
      const session = queryOne<SessionDbRow>(
        `SELECT * FROM autopay_sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
        [input.sessionId, input.now],
      );
      if (!session || session.nonce_counter !== input.expectedCounter) return 'session_moved';
      const total = input.reservations.reduce((sum, r) => sum + r.amountWei, 0n);
      if (BigInt(session.spent_wei) + total > BigInt(session.budget_wei)) return 'budget_exceeded';
      const moved = execute(
        `UPDATE autopay_sessions SET nonce_counter = nonce_counter + 1 WHERE id = ? AND nonce_counter = ? AND revoked_at IS NULL`,
        [input.sessionId, input.expectedCounter],
      );
      if (moved.changes !== 1) return 'session_moved';
      for (const r of input.reservations) {
        post({ sessionId: input.sessionId, ticketId: input.ticketId, stepIndex: r.stepIndex, kind: 'reserve', delta: r.amountWei, now: input.now });
      }
      execute(
        `INSERT INTO autopay_executions (ticket_id, session_id, user_id, counter, auth_mac, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?)`,
        [input.ticketId, input.sessionId, input.userId, input.expectedCounter + 1, input.authMac, input.now, input.now],
      );
      return 'claimed';
    });
  },

  /** A mined step: replace its reservation with the actual cost (value + gas used × price). */
  settleStep(input: { sessionId: string; ticketId: string; stepIndex: number; actualWei: bigint; txHash: string; now: number }): void {
    transaction(() => {
      const reserved = autopayRepository.reservedFor(input.ticketId, input.stepIndex);
      post({ ...input, kind: 'settle', delta: input.actualWei - reserved });
    });
  },

  /** Steps never sent: give their reservation back. */
  releaseSteps(input: { sessionId: string; ticketId: string; stepIndexes: readonly number[]; now: number }): void {
    transaction(() => {
      for (const stepIndex of input.stepIndexes) {
        const left = autopayRepository.reservedFor(input.ticketId, stepIndex);
        if (left > 0n) post({ sessionId: input.sessionId, ticketId: input.ticketId, stepIndex, kind: 'release', delta: -left, now: input.now });
      }
    });
  },

  /** What is still held for a step: reserve + any settle/release rows so far (0 once settled or released). */
  reservedFor(ticketId: string, stepIndex: number): bigint {
    const rows = query<{ kind: string; amount_wei: string }>(
      `SELECT kind, amount_wei FROM autopay_ledger WHERE ticket_id = ? AND step_index = ?`,
      [ticketId, stepIndex],
    );
    if (rows.some((row) => row.kind !== 'reserve')) return 0n;
    return rows.reduce((sum, row) => sum + BigInt(row.amount_wei), 0n);
  },

  /** spent_wei re-derived from the ledger: must always equal the session's stored value. */
  ledgerTotal(sessionId: string): bigint {
    return query<{ amount_wei: string }>(`SELECT amount_wei FROM autopay_ledger WHERE session_id = ?`, [sessionId])
      .reduce((sum, row) => sum + BigInt(row.amount_wei), 0n);
  },

  getExecution(ticketId: string): { sessionId: string; userId: string; counter: number; authMac: string; status: AutopayExecutionStatus } | undefined {
    const row = queryOne<{ session_id: string; user_id: string; counter: number; auth_mac: string; status: AutopayExecutionStatus }>(
      `SELECT session_id, user_id, counter, auth_mac, status FROM autopay_executions WHERE ticket_id = ?`,
      [ticketId],
    );
    return row ? { sessionId: row.session_id, userId: row.user_id, counter: row.counter, authMac: row.auth_mac, status: row.status } : undefined;
  },

  moveExecution(ticketId: string, from: readonly AutopayExecutionStatus[], to: AutopayExecutionStatus, now: number, reasonCode?: string): boolean {
    const placeholders = from.map(() => '?').join(', ');
    return execute(
      `UPDATE autopay_executions SET status = ?, reason_code = ?, updated_at = ? WHERE ticket_id = ? AND status IN (${placeholders})`,
      [to, reasonCode ?? null, now, ticketId, ...from],
    ).changes === 1;
  },

  listCandidateTicketIds(limit: number): string[] {
    return query<{ id: string }>(
      `SELECT ref.execution_id AS id
         FROM execution_trxn_reference ref
         JOIN simulation_results r ON r.id = ref.execution_id
         JOIN autopay_wallets w
           ON w.address = lower(json_extract(r.final_json, '$.handoff.account.address'))
          AND w.archived_at IS NULL
        WHERE ref.execution_status = 'awaiting_approval'
          AND json_extract(r.final_json, '$.autopay.sessionId') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM autopay_executions e WHERE e.ticket_id = ref.execution_id)
          AND NOT EXISTS (SELECT 1 FROM autopay_results x WHERE x.ticket_id = ref.execution_id)
        GROUP BY ref.execution_id
        ORDER BY MIN(ref.created_at)
        LIMIT ?`,
      [limit],
    ).map((row) => row.id);
  },

  listUnfinishedExecutions(): string[] {
    return query<{ ticket_id: string }>(`SELECT ticket_id FROM autopay_executions WHERE status IN ('claimed', 'sending', 'sent')`)
      .map((row) => row.ticket_id);
  },

  saveResult(input: { report: AutopayReport; userId: string; walletId: string; now: number }): void {
    const { report } = input;
    execute(
      `INSERT INTO autopay_results (ticket_id, user_id, wallet_id, chain_id, status, report_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ticket_id) DO UPDATE SET status = excluded.status, report_json = excluded.report_json, updated_at = excluded.updated_at`,
      [report.ticketId, input.userId, input.walletId, report.chainId, report.status, JSON.stringify(report), input.now, input.now],
    );
  },

  getResult(userId: string, ticketId: string): AutopayReport | undefined {
    const row = queryOne<{ report_json: string }>(
      `SELECT report_json FROM autopay_results WHERE ticket_id = ? AND user_id = ?`,
      [ticketId, userId],
    );
    return row ? (JSON.parse(row.report_json) as AutopayReport) : undefined;
  },

  listResults(userId: string, chainId: number, limit: number): AutopayReport[] {
    return query<{ report_json: string }>(
      `SELECT report_json FROM autopay_results WHERE user_id = ? AND chain_id = ? ORDER BY created_at DESC LIMIT ?`,
      [userId, chainId, limit],
    ).map((row) => JSON.parse(row.report_json) as AutopayReport);
  },

  audit(entry: { userId: string; walletId?: string | null; action: string; outcome: string; detail?: string; now: number }): void {
    execute(
      `INSERT INTO autopay_audit (user_id, wallet_id, action, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [entry.userId, entry.walletId ?? null, entry.action, entry.outcome, entry.detail ?? null, entry.now],
    );
  },
};

export type AutopayRepository = typeof autopayRepository;
