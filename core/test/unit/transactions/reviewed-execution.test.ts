import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDatabase, execute, initDatabase, query, queryOne } from '../../../src/db/index.js';
import { createReviewedExecution } from '../../../src/transactions/reviewed-execution.js';
import type { AttemptSnapshot, IntentReview } from '../../../src/transactions/intent-review.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { saveSimulationResult } from '../../../src/repositories/orchestrator-runs/index.js';
import { getExecutionTicket } from '../../../src/repositories/execution-tickets/index.js';
import { userPolicyStore } from '../../../src/repositories/user-policy.repository.js';
import { parseUserConfigurables } from '../../../src/policy/index.js';
import type { ChatHost } from '../../../src/chat/agent-runtime.js';
import { CONTEXT, Harness, RESOLVED, UNRESOLVED, partialFixture } from '../orchestrator/fakes.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { AutopayCrypto, StaticMasterKey, autopayRepository } from '../../../src/autopay/index.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

let dir: string;
before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'intent-review-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});
after(() => { closeDatabase(); fs.rmSync(dir, { recursive: true, force: true }); });
const host: ChatHost = { userId: CONTEXT.userId, chatSessionId: CONTEXT.sessionId, turnId: 'turn',
  walletAddress: RESOLVED.account.address, walletChainId: RESOLVED.chainId, firewall: { verdict: 'ALLOW', traceId: 'trace' } };
const approve: IntentReview = { decision: 'approve', mode: 'send', findings: [] };
let count = 0;
function fixture(execution: Pick<ChatHost, 'executionMode' | 'autopaySessionRef'> = {}, rootRunId?: string) {
  const n = ++count;
  const harness = new Harness();
  const workflow = createReviewedExecution({ ...host, ...execution }, `task-${n}`, { ttlMs: 60_000, ...(rootRunId ? { rootRunId } : {}) });
  const context = { ...CONTEXT, ...execution };
  const snapshot: AttemptSnapshot = { request: 'Send <Placeholder_Number1> ETH to each recipient', clarifications: [], origins: [],
    items: RESOLVED.steps.map((transaction, i) => ({ itemId: `item-${i}`, position: i + 1, tool: 'build_txn',
      input: { to: `<Placeholder_Public_address${i + 1}>`, value: '<Placeholder_Number1>' }, transaction })) };
  const prepare = async () => {
    const id = workflow.begin(snapshot);
    const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => `sim-${n}-${Date.now()}-${Math.random()}` }).prepare(UNRESOLVED, context);
    const sim = saveSimulationResult({ run, raw: UNRESOLVED, context });
    workflow.simulated(id, sim);
    return { id, sim, run };
  };
  return { workflow, snapshot, harness, prepare };
}

test('publishes the reviewed stored batch once without another simulation; no ticket exists before review', async () => {
  const { workflow, harness, prepare } = fixture();
  const { id, sim } = await prepare();
  assert.equal(getExecutionTicket(sim), undefined);
  assert.throws(() => workflow.execute(id), /approved send/);
  workflow.reviewed(id, approve);
  assert.equal(workflow.execute(id).ticketId, sim);
  assert.equal(workflow.execute(id).ticketId, sim);
  assert.equal(harness.count('sim'), 3);
  assert.equal(getExecutionTicket(sim)?.transactionRequests.length, 3);
  assert.equal(queryOne<{ n: number }>('SELECT count(*) AS n FROM execution_trxn_reference WHERE execution_id = ?', [sim])?.n, 3);
});

test('reviewed tickets retain the explicit execution mode and the vault reference from simulation', async () => {
  // Autopay v2: the request pays from the user's own vault, so the intent account must be that registered vault.
  const sessionRef = 'ab'.repeat(32);
  const crypto = new AutopayCrypto(new StaticMasterKey(Buffer.alloc(32, 3)));
  const executor = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  autopayRepository.insertPendingVault({ id: sessionRef, userId: CONTEXT.userId, chainId: RESOLVED.chainId,
    ownerAddress: `0x${'0a'.repeat(20)}`, executorAddress: executor,
    key: crypto.sealExecutorKey(Buffer.alloc(32, 1), { recordId: sessionRef, userId: CONTEXT.userId, address: executor, chainId: RESOLVED.chainId }),
    now: Date.now() });
  autopayRepository.activateVault({ id: sessionRef, vaultAddress: RESOLVED.account.address, deployTxHash: null,
    soft: { paused: false, expiry: 2_000_000_000, minInterval: 0, recipients: [], tokens: [] }, now: Date.now() });
  const optedIn = fixture({ executionMode: 'autopay', autopaySessionRef: sessionRef });
  const { id, sim } = await optedIn.prepare();
  optedIn.workflow.reviewed(id, approve);
  optedIn.workflow.execute(id);
  const ticket = getExecutionTicket(sim)!;
  assert.equal(ticket.executionMode, 'autopay');
  assert.equal(ticket.autopaySessionRef, sessionRef);

  const manual = fixture();
  const normal = await manual.prepare();
  manual.workflow.reviewed(normal.id, approve);
  manual.workflow.execute(normal.id);
  assert.equal(getExecutionTicket(normal.sim)?.executionMode, 'wallet');
  assert.equal(getExecutionTicket(normal.sim)?.autopaySessionRef, null);

  const tampered = fixture({ executionMode: 'autopay', autopaySessionRef: sessionRef });
  const changed = await tampered.prepare();
  tampered.workflow.reviewed(changed.id, approve);
  execute("UPDATE simulation_results SET final_json = json_set(final_json, '$.autopay.sessionId', ?) WHERE id = ?", ['cd'.repeat(32), changed.sim]);
  assert.throws(() => tampered.workflow.execute(changed.id), /matching stored simulation/);
  assert.equal(getExecutionTicket(changed.sim), undefined);
  // The fixture vault reuses the harness wallet address (impossible on chain: a vault is a contract); drop it so later
  // tests see that wallet's own policy again.
  autopayRepository.archiveVault(sessionRef, Date.now());
});

test('dry-run review, stop and a construction mismatch cannot publish a ticket', async () => {
  for (const review of [{ ...approve, mode: 'dry_run' }, { ...approve, decision: 'cannot_proceed' }, { ...approve, decision: 'rebuild_required' }] as IntentReview[]) {
    const { workflow, prepare } = fixture();
    const { id, sim } = await prepare();
    workflow.reviewed(id, review);
    assert.throws(() => workflow.execute(id), /approved send/);
    assert.equal(getExecutionTicket(sim), undefined);
  }
});

test('the reviewed ticket contains exactly the surviving subset with original exclusion numbering', async () => {
  const { workflow, harness, prepare } = fixture();
  let denied = false;
  harness.pre = ({ stepIndex }) => {
    if (!denied && stepIndex === 2) { denied = true; return { allowed: false, reasonCode: 'transaction_limit_exceeded' }; }
    return { allowed: true };
  };
  const { id, sim } = await prepare();
  workflow.reviewed(id, approve);
  const result = workflow.execute(id);
  assert.deepEqual(result.droppedSteps, [{ stepIndex: 2, reasonCode: 'transaction_limit_exceeded' }]);
  const ticket = getExecutionTicket(sim)!;
  assert.deepEqual(ticket.plan?.keptSteps, [1, 3]);
  assert.equal(ticket.transactionRequests.length, 2);
});

test('a stored handoff changed after review cannot publish different transactions', async () => {
  const { workflow, prepare } = fixture();
  const { id, sim } = await prepare();
  workflow.reviewed(id, approve);
  execute("UPDATE simulation_results SET final_json = json_set(final_json, '$.handoff.transactionRequests[0].value', '1') WHERE id = ?", [sim]);
  assert.throws(() => workflow.execute(id), /no longer matches/);
  assert.equal(getExecutionTicket(sim), undefined);
});

test('attempt snapshots and correction counts persist; old attempts cannot publish and corrections are bounded', async () => {
  const { workflow, snapshot, prepare } = fixture();
  const attempts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const { id } = await prepare();
    attempts.push(id);
    workflow.reviewed(id, { decision: 'rebuild_required', mode: 'send', findings: ['Wrong amount reference'] });
  }
  assert.throws(() => workflow.begin(snapshot), /three corrections/);
  assert.throws(() => workflow.execute(attempts[0]!), /current attempt/);
  const rows = query<{ correction_count: number; snapshot_json: string }>('SELECT correction_count, snapshot_json FROM transaction_attempts WHERE id IN (SELECT value FROM json_each(?)) ORDER BY attempt_number', [JSON.stringify(attempts)]);
  assert.deepEqual(rows.map((row) => row.correction_count), [0, 1, 2, 3]);
  assert.deepEqual(JSON.parse(rows[0]!.snapshot_json), snapshot);
});

test('owner, chat, wallet and chain binding prevent publishing someone else\'s attempt', async () => {
  const { workflow, prepare } = fixture();
  const { id } = await prepare();
  workflow.reviewed(id, approve);
  const task = queryOne<{ task_id: string }>('SELECT task_id FROM transaction_attempts WHERE id = ?', [id])!.task_id;
  for (const changed of [{ userId: 'other' }, { chatSessionId: 'other-chat' }, { walletAddress: '0x1111111111111111111111111111111111111111' }, { walletChainId: 1 }]) {
    assert.throws(() => createReviewedExecution({ ...host, ...changed }, task).execute(id), /current attempt/);
  }
});

test('stale simulation or changed policies require a fresh simulation and review', async () => {
  const { workflow, prepare } = fixture();
  const { id, sim } = await prepare();
  workflow.reviewed(id, approve);
  const task = queryOne<{ task_id: string }>('SELECT task_id FROM transaction_attempts WHERE id = ?', [id])!.task_id;
  assert.throws(() => createReviewedExecution(host, task, { ttlMs: 1, now: () => Date.now() + 60_000 }).execute(id), /changed/);
  userPolicyStore.update(host.userId, host.walletAddress!, () => parseUserConfigurables({ version: '1', supportedOperations: [], allowedChains: [],
    maximumTransactionAmounts: [], maximumGasCosts: [], dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' } }));
  assert.throws(() => workflow.execute(id), /changed/);
  assert.equal(getExecutionTicket(sim), undefined);
});

test('abandonment prevents publication while scoped reference origins survive for later clarification turns', async () => {
  const { workflow, prepare } = fixture();
  const origins = [{ ref: '<Placeholder_Public_address7>', tool: 'resolve', input: { name: '<Placeholder_Contact_name1>' }, inputRefs: ['<Placeholder_Contact_name1>'] },
    { ref: '<Placeholder_Number9>', tool: 'reference_calculator', input: { expression: '<Placeholder_Number1> / 2' }, inputRefs: ['<Placeholder_Number1>'] }];
  workflow.recordOrigins(origins);
  assert.deepEqual(workflow.origins(origins.map((o) => o.ref)), origins);
  assert.deepEqual(createReviewedExecution({ ...host, chatSessionId: 'different' }, 'different').origins(origins.map((o) => o.ref)), []);
  const { id } = await prepare();
  workflow.reviewed(id, approve);
  workflow.abandon(id);
  assert.throws(() => workflow.execute(id), /approved send/);
});


test('a reviewed partially failing simulation publishes exactly its stored surviving transactions without simulating again', async () => {
  const { harness, intent } = partialFixture([1,2,3,4].map((n) => ({...RESOLVED.steps[0]!,value:String(111*n),
    to:n===2?RESOLVED.account.address:RESOLVED.steps[0]!.to})), [1,3]);
  const workflow = createReviewedExecution(host, `partial-task-${++count}`, { ttlMs: 60_000 });
  const attempt = workflow.begin({ request:'Send four transfers',clarifications:[],origins:[],
    items:intent.steps.map((transaction,index) => ({itemId:`partial-${index}`,position:index+1,tool:'build_txn',input:{},transaction})) });
  const run = await createOrchestrator(harness.dependencies()).prepare(intent,CONTEXT);
  const sim = saveSimulationResult({run,raw:intent,context:CONTEXT});
  workflow.simulated(attempt,sim);
  assert.equal(getExecutionTicket(sim),undefined);
  workflow.reviewed(attempt,approve);
  const before = harness.count('sim');
  const publication = workflow.execute(attempt);
  assert.equal(harness.count('sim'),before);
  const ticket = getExecutionTicket(publication.ticketId)!;
  assert.deepEqual(ticket.plan?.keptSteps,[2,4]);
  assert.deepEqual(ticket.transactionRequests.map((request) => request.value),['222','444']);
  assert.deepEqual(ticket.simulation?.originalOutcomes?.map((outcome) => outcome.executableStep),[null,1,null,2]);
});


test('staged publication keeps a parent spending budget and counts confirmed usage rather than resetting per subtask', async () => {
  execute('INSERT OR IGNORE INTO agent_sessions (id,created_at,updated_at) VALUES (?,1,1)', [host.chatSessionId]);
  const root = 'root-spending';
  execute("INSERT INTO agent_runs (id,session_id,user_message,status,started_at,workflow_json) VALUES (?,?,'send','running',1,?)", [root, host.chatSessionId, JSON.stringify({ status: 'running', host })]);
  const amount = BigInt(RESOLVED.steps[0]!.value);
  userPolicyStore.update(host.userId, host.walletAddress!, () => parseUserConfigurables({ version: '1', supportedOperations: [], allowedChains: [], maximumTransactionAmounts: [],
    maximumPromptAmounts: [{ chainId: RESOLVED.chainId, asset: 'native', amount: String(amount * 4n) }], maximumGasCosts: [], dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' } }));
  const first = fixture({}, root); const a = await first.prepare(); first.workflow.reviewed(a.id, approve); first.workflow.execute(a.id);
  execute("UPDATE trxn_status SET status = 'confirmed', token_spending_json = '{}' WHERE id IN (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ?)", [a.sim]);
  const second = fixture({}, root); const b = await second.prepare(); second.workflow.reviewed(b.id, approve);
  assert.throws(() => second.workflow.execute(b.id), /parent-request limit/);
  assert.equal(getExecutionTicket(b.sim), undefined);
  assert.equal(queryOne<{root_run_id: string}>('SELECT root_run_id FROM transaction_attempts WHERE id = ?', [b.id])?.root_run_id, root);
  execute("UPDATE trxn_status SET status = 'skipped' WHERE id IN (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ?)", [a.sim]);
  assert.equal(second.workflow.execute(b.id).ticketId, b.sim);
});

test('cancelled parent requests cannot publish a reviewed child ticket', async () => {
  const root = 'root-cancelled';
  execute("INSERT INTO agent_runs (id,session_id,user_message,status,started_at,workflow_json) VALUES (?,?,'send','running',1,?)", [root, host.chatSessionId, JSON.stringify({ status: 'cancelled', host })]);
  const child = fixture({}, root); const result = await child.prepare(); child.workflow.reviewed(result.id, approve);
  assert.throws(() => child.workflow.execute(result.id), /parent request/);
  assert.equal(getExecutionTicket(result.sim), undefined);
});
