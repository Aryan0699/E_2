// autopay.repository.ts
// SQL for the Autopay v2 tables. Ciphertext in, ciphertext out: nothing here can decrypt.
// Readable from the MCP process too (vault lookups, no keys): it never imports the keystore.

import { execute, query, queryOne, transaction } from '../db/index.js';
import { packSealed, unpackSealed, type ExecutorKeyRecord } from './autopay.crypto.js';
import type { SoftPolicy } from './autopay.policy.js';
import type { AutopayReport } from './autopay.report.js';

export type AutopayVaultStatus = 'pending' | 'active' | 'archived';

export interface AutopayVaultRow {
  /** 64 hex chars. Also the host-side `autopaySessionRef` that tags an opted-in request and its tickets. */
  readonly id: string;
  readonly userId: string;
  readonly chainId: number;
  readonly ownerAddress: `0x${string}`;
  readonly vaultAddress: `0x${string}` | null;
  readonly executorAddress: `0x${string}`;
  readonly key: ExecutorKeyRecord;
  readonly status: AutopayVaultStatus;
  readonly paused: boolean;
  readonly deployTxHash: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type AutopayExecutionStatus = 'claimed' | 'sending' | 'sent' | 'succeeded' | 'failed';

interface VaultDbRow {
  id: string; user_id: string; chain_id: number; owner_address: string; vault_address: string | null; executor_address: string;
  enc_version: number; kek_id: string; wrap_salt: string; wrapped_dek: string; key_ciphertext: string;
  status: AutopayVaultStatus; paused: number; deploy_tx_hash: string | null; created_at: number; updated_at: number;
}

const toVault = (row: VaultDbRow): AutopayVaultRow => ({
  id: row.id,
  userId: row.user_id,
  chainId: row.chain_id,
  ownerAddress: row.owner_address as `0x${string}`,
  vaultAddress: row.vault_address as `0x${string}` | null,
  executorAddress: row.executor_address as `0x${string}`,
  key: {
    version: row.enc_version,
    kekId: row.kek_id,
    wrapSalt: Buffer.from(row.wrap_salt, 'base64url'),
    wrappedDek: unpackSealed(row.wrapped_dek),
    keyCiphertext: unpackSealed(row.key_ciphertext),
  },
  status: row.status,
  paused: row.paused === 1,
  deployTxHash: row.deploy_tx_hash,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const autopayRepository = {
  /** A new pending record: the executor exists, the vault is not deployed yet. Replaces an older pending one. */
  insertPendingVault(input: {
    id: string; userId: string; chainId: number; ownerAddress: string; executorAddress: string; key: ExecutorKeyRecord; now: number;
  }): void {
    transaction(() => {
      execute(`UPDATE autopay_vaults SET status = 'archived', updated_at = ? WHERE user_id = ? AND chain_id = ? AND status = 'pending'`,
        [input.now, input.userId, input.chainId]);
      execute(
        `INSERT INTO autopay_vaults (id, user_id, chain_id, owner_address, vault_address, executor_address, enc_version, kek_id,
           wrap_salt, wrapped_dek, key_ciphertext, status, paused, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        [input.id, input.userId, input.chainId, input.ownerAddress.toLowerCase(), input.executorAddress.toLowerCase(),
          input.key.version, input.key.kekId, input.key.wrapSalt.toString('base64url'), packSealed(input.key.wrappedDek),
          packSealed(input.key.keyCiphertext), input.now, input.now],
      );
    });
  },

  activateVault(input: { id: string; vaultAddress: string; deployTxHash: string | null; soft: SoftPolicy; now: number }): void {
    transaction(() => {
      execute(`UPDATE autopay_vaults SET status = 'active', vault_address = ?, deploy_tx_hash = ?, paused = 0, updated_at = ?
               WHERE id = ? AND status = 'pending'`,
        [input.vaultAddress.toLowerCase(), input.deployTxHash, input.now, input.id]);
      autopayRepository.saveSoftPolicy(input.id, input.soft, input.now);
    });
  },

  archiveVault(id: string, now: number): void {
    execute(`UPDATE autopay_vaults SET status = 'archived', updated_at = ? WHERE id = ?`, [now, id]);
  },

  setPaused(id: string, paused: boolean, now: number): void {
    execute(`UPDATE autopay_vaults SET paused = ?, updated_at = ? WHERE id = ? AND status = 'active'`, [paused ? 1 : 0, now, id]);
  },

  /** The user's live record (pending or active) for a chain. */
  liveVault(userId: string, chainId: number): AutopayVaultRow | undefined {
    const row = queryOne<VaultDbRow>(`SELECT * FROM autopay_vaults WHERE user_id = ? AND chain_id = ? AND status <> 'archived'`, [userId, chainId]);
    return row ? toVault(row) : undefined;
  },

  liveVaults(userId: string): AutopayVaultRow[] {
    return query<VaultDbRow>(`SELECT * FROM autopay_vaults WHERE user_id = ? AND status <> 'archived' ORDER BY chain_id`, [userId]).map(toVault);
  },

  /** Vaults this user set up earlier on this chain and later removed from this device (newest first). */
  previousVaultAddresses(userId: string, chainId: number): string[] {
    return query<{ vault_address: string }>(
      `SELECT vault_address FROM autopay_vaults WHERE user_id = ? AND chain_id = ? AND status = 'archived' AND vault_address IS NOT NULL
       GROUP BY vault_address ORDER BY MAX(updated_at) DESC LIMIT 5`,
      [userId, chainId],
    ).map((r) => r.vault_address);
  },

  vaultById(id: string): AutopayVaultRow | undefined {
    const row = queryOne<VaultDbRow>(`SELECT * FROM autopay_vaults WHERE id = ?`, [id]);
    return row ? toVault(row) : undefined;
  },

  /** An ACTIVE vault by its contract address on a chain. */
  activeVaultByAddress(chainId: number, address: string): AutopayVaultRow | undefined {
    const row = queryOne<VaultDbRow>(
      `SELECT * FROM autopay_vaults WHERE chain_id = ? AND vault_address = ? AND status = 'active'`,
      [chainId, address.toLowerCase()],
    );
    return row ? toVault(row) : undefined;
  },

  /** Any ACTIVE vault with this contract address (any chain). Used to map a vault account to its owner. */
  activeVaultsByAddress(address: string): AutopayVaultRow[] {
    return query<VaultDbRow>(`SELECT * FROM autopay_vaults WHERE vault_address = ? AND status = 'active'`, [address.toLowerCase()]).map(toVault);
  },

  getSoftPolicy(vaultId: string): SoftPolicy | undefined {
    const row = queryOne<{ policy_json: string }>(`SELECT policy_json FROM autopay_soft_policies WHERE vault_id = ?`, [vaultId]);
    return row ? (JSON.parse(row.policy_json) as SoftPolicy) : undefined;
  },

  saveSoftPolicy(vaultId: string, soft: SoftPolicy, now: number): void {
    execute(
      `INSERT INTO autopay_soft_policies (vault_id, policy_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(vault_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      [vaultId, JSON.stringify(soft), now],
    );
  },

  /** Claims a ticket for execution exactly once. False when it was already claimed (or finished). */
  claimExecution(input: { ticketId: string; vaultId: string; userId: string; now: number }): boolean {
    const result = execute(
      `INSERT OR IGNORE INTO autopay_vault_executions (ticket_id, vault_id, user_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'claimed', ?, ?)`,
      [input.ticketId, input.vaultId, input.userId, input.now, input.now],
    );
    return result.changes === 1;
  },

  getExecution(ticketId: string): { vaultId: string; userId: string; status: AutopayExecutionStatus } | undefined {
    const row = queryOne<{ vault_id: string; user_id: string; status: AutopayExecutionStatus }>(
      `SELECT vault_id, user_id, status FROM autopay_vault_executions WHERE ticket_id = ?`, [ticketId]);
    return row ? { vaultId: row.vault_id, userId: row.user_id, status: row.status } : undefined;
  },

  moveExecution(ticketId: string, from: readonly AutopayExecutionStatus[], to: AutopayExecutionStatus, now: number, reasonCode?: string): boolean {
    const placeholders = from.map(() => '?').join(', ');
    const result = execute(
      `UPDATE autopay_vault_executions SET status = ?, reason_code = COALESCE(?, reason_code), updated_at = ?
       WHERE ticket_id = ? AND status IN (${placeholders})`,
      [to, reasonCode ?? null, now, ticketId, ...from],
    );
    return result.changes === 1;
  },

  /** Opted-in tickets waiting for the executor: tagged autopay, sourced from an active vault, not yet claimed. */
  listCandidateTicketIds(limit: number): string[] {
    return query<{ id: string }>(
      `SELECT ref.execution_id AS id
         FROM execution_trxn_reference ref
         JOIN simulation_results r ON r.id = ref.execution_id
         JOIN autopay_vaults v
           ON v.vault_address = lower(json_extract(r.final_json, '$.handoff.account.address'))
          AND v.id = json_extract(r.final_json, '$.autopay.sessionId')
          AND v.status = 'active'
        WHERE ref.execution_status = 'awaiting_approval'
          AND NOT EXISTS (SELECT 1 FROM autopay_vault_executions e WHERE e.ticket_id = ref.execution_id)
          AND NOT EXISTS (SELECT 1 FROM autopay_results x WHERE x.ticket_id = ref.execution_id)
        GROUP BY ref.execution_id
        ORDER BY MIN(ref.created_at)
        LIMIT ?`,
      [limit],
    ).map((row) => row.id);
  },

  listUnfinishedExecutions(): string[] {
    return query<{ ticket_id: string }>(
      `SELECT ticket_id FROM autopay_vault_executions WHERE status IN ('claimed', 'sending', 'sent')`,
    ).map((row) => row.ticket_id);
  },

  saveResult(input: { report: AutopayReport; userId: string; vaultId: string; now: number }): void {
    const { report } = input;
    execute(
      `INSERT INTO autopay_results (ticket_id, user_id, wallet_id, chain_id, status, report_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ticket_id) DO UPDATE SET status = excluded.status, report_json = excluded.report_json, updated_at = excluded.updated_at`,
      [report.ticketId, input.userId, input.vaultId, report.chainId, report.status, JSON.stringify(report), input.now, input.now],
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

  /** Append-only (SQLite triggers). `vaultId` is stored in the shared `wallet_id` column. */
  audit(entry: { userId: string; vaultId?: string | null; action: string; outcome: string; detail?: string; now: number }): void {
    execute(
      `INSERT INTO autopay_audit (user_id, wallet_id, action, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [entry.userId, entry.vaultId ?? null, entry.action, entry.outcome, entry.detail ?? null, entry.now],
    );
  },

  listAudit(userId: string, vaultId: string, limit: number): { action: string; outcome: string; detail: string | null; createdAt: number }[] {
    return query<{ action: string; outcome: string; detail: string | null; created_at: number }>(
      `SELECT action, outcome, detail, created_at FROM autopay_audit WHERE user_id = ? AND wallet_id = ? ORDER BY id DESC LIMIT ?`,
      [userId, vaultId, limit],
    ).map((r) => ({ action: r.action, outcome: r.outcome, detail: r.detail, createdAt: r.created_at }));
  },
};

export type AutopayRepository = typeof autopayRepository;

/** Maps a vault account to the address whose policy and blocked list apply: the vault's owner (the user's wallet). */
export function policyAddressFor(repository: Pick<AutopayRepository, 'activeVaultsByAddress'>, userId: string, address: string): string {
  const vault = repository.activeVaultsByAddress(address).find((v) => v.userId === userId);
  return vault ? vault.ownerAddress : address.toLowerCase();
}
