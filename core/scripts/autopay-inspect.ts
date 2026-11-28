// Read-only view of autopay state, for manual testing:
//   npm run autopay:inspect            sessions (budget / spent / ledger check), last results, last audit rows
// Prints no key material: only ciphertext exists in the database, and this script does not even print that.

import { closeDatabase, initDatabase, query } from '../src/db/index.js';
import { autopayRepository } from '../src/autopay/autopay.repository.js';

initDatabase();
try {
  const sessions = query<{ id: string; user_id: string; budget_wei: string; spent_wei: string; max_tx_wei: string; nonce_counter: number; expires_at: number; revoked_at: number | null; revoked_reason: string | null }>(
    `SELECT id, user_id, budget_wei, spent_wei, max_tx_wei, nonce_counter, expires_at, revoked_at, revoked_reason
       FROM autopay_sessions ORDER BY created_at DESC LIMIT 10`,
  );
  console.log('\n== sessions (newest first) ==');
  for (const s of sessions) {
    const ledger = autopayRepository.ledgerTotal(s.id);
    console.log({
      session: `${s.id.slice(0, 12)}…`,
      user: s.user_id,
      live: s.revoked_at === null && s.expires_at > Date.now(),
      revoked: s.revoked_reason,
      budgetWei: s.budget_wei,
      spentWei: s.spent_wei,
      ledgerWei: ledger.toString(),
      ledgerMatches: ledger.toString() === s.spent_wei ? 'OK' : 'MISMATCH',
      maxTxWei: s.max_tx_wei,
      nonceCounter: s.nonce_counter,
    });
  }

  console.log('\n== ledger (last 15) ==');
  console.table(query(`SELECT substr(session_id,1,12) AS session, ticket_id, step_index, kind, amount_wei, tx_hash FROM autopay_ledger ORDER BY id DESC LIMIT 15`));

  console.log('\n== results (last 10) ==');
  for (const row of query<{ ticket_id: string; status: string; report_json: string }>(
    `SELECT ticket_id, status, report_json FROM autopay_results ORDER BY created_at DESC LIMIT 10`,
  )) {
    const report = JSON.parse(row.report_json) as { headline: string; failure: { reasonCode: string } | null };
    console.log(`${row.status.padEnd(9)} ${row.ticket_id}  ${report.headline}${report.failure ? `  [${report.failure.reasonCode}]` : ''}`);
  }

  console.log('\n== audit (last 15) ==');
  console.table(query(`SELECT datetime(created_at/1000,'unixepoch') AS at, user_id, action, outcome, detail FROM autopay_audit ORDER BY id DESC LIMIT 15`));
} finally {
  closeDatabase();
}
