// Read-only view of Autopay v2 state, for manual testing:
//   npm run autopay:inspect            vault records, soft policies, last results, last audit rows
// Prints no key material: only ciphertext exists in the database, and this script does not even print that.
// The hard policy lives on chain: read it with GET /autopay?chainId= or the vault's `policy()` view.

import { closeDatabase, initDatabase, query } from '../src/db/index.js';

initDatabase();
try {
  console.log('\n== vaults (newest first) ==');
  console.table(query(`SELECT substr(id,1,12) AS id, user_id, chain_id, status, paused, owner_address, vault_address, executor_address,
      datetime(updated_at/1000,'unixepoch') AS updated FROM autopay_vaults ORDER BY created_at DESC LIMIT 10`));

  console.log('\n== soft policies ==');
  for (const row of query<{ vault_id: string; policy_json: string }>(`SELECT vault_id, policy_json FROM autopay_soft_policies ORDER BY updated_at DESC LIMIT 10`)) {
    console.log(`${row.vault_id.slice(0, 12)}…`, JSON.parse(row.policy_json));
  }

  console.log('\n== executions (last 10) ==');
  console.table(query(`SELECT ticket_id, substr(vault_id,1,12) AS vault, status, reason_code FROM autopay_vault_executions ORDER BY updated_at DESC LIMIT 10`));

  console.log('\n== results (last 10) ==');
  for (const row of query<{ ticket_id: string; status: string; report_json: string }>(
    `SELECT ticket_id, status, report_json FROM autopay_results ORDER BY created_at DESC LIMIT 10`,
  )) {
    const report = JSON.parse(row.report_json) as { headline: string; failure: { reasonCode: string } | null };
    console.log(`${row.status.padEnd(9)} ${row.ticket_id}  ${report.headline}${report.failure ? `  [${report.failure.reasonCode}]` : ''}`);
  }

  console.log('\n== audit (last 20) ==');
  console.table(query(`SELECT datetime(created_at/1000,'unixepoch') AS at, user_id, action, outcome, detail FROM autopay_audit ORDER BY id DESC LIMIT 20`));
} finally {
  closeDatabase();
}
