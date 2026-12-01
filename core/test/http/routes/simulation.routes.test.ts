import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { simulationRoutes } from '../../../src/http/routes/simulation.routes.js';
import { createReviewedExecution } from '../../../src/transactions/reviewed-execution.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { saveSimulationResult } from '../../../src/repositories/orchestrator-runs/index.js';
import { getExecutionTicket } from '../../../src/repositories/execution-tickets/index.js';
import { CONTEXT, Harness, RESOLVED, UNRESOLVED } from '../../unit/orchestrator/fakes.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { bearer, fakeAuth, serve, type Served } from './_helpers.js';

let dir: string;
let server: Served;
let simulationId: string;
let attemptId: string;
let workflow: ReturnType<typeof createReviewedExecution>;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewed-preview-'));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider(), logger: testLogger(config) });
  workflow = createReviewedExecution({ userId: CONTEXT.userId, chatSessionId: CONTEXT.sessionId, turnId: 'preview',
    firewall: { verdict: 'ALLOW', traceId: 'preview' }, walletAddress: RESOLVED.account.address, walletChainId: RESOLVED.chainId }, 'preview-task');
  attemptId = workflow.begin({ request: 'Prepare transfers', clarifications: [], origins: [],
    items: RESOLVED.steps.map((transaction, index) => ({ itemId: String(index), position: index + 1, tool: 'build_txn', input: {}, transaction })) });
  const run = await createOrchestrator(new Harness().dependencies()).prepare(UNRESOLVED, CONTEXT);
  simulationId = saveSimulationResult({ run, raw: UNRESOLVED, context: CONTEXT });
  workflow.simulated(attemptId, simulationId);
  server = await serve('/chat/simulations', simulationRoutes(fakeAuth()));
});
after(async () => { await server?.close(); closeDatabase(); fs.rmSync(dir, { recursive: true, force: true }); });

test('prepared list requires authentication and hides runs that are not yet approved', async () => {
  assert.equal((await fetch(server.url('/'))).status, 401);
  const response = await fetch(server.url('/'), { headers: bearer() });
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as any).prepared, []);
});
test('preview requires authentication and successful intent review', async () => {
  assert.equal((await fetch(server.url(`/${simulationId}`))).status, 401);
  assert.equal((await fetch(server.url(`/${simulationId}`), { headers: bearer() })).status, 404);
});
test('approved preparation returns full preview and warnings without creating a ticket', async () => {
  workflow.reviewed(attemptId, { decision: 'approve', mode: 'dry_run', findings: [], warnings: ['Gas exceeds your requested estimate.'] });
  const response = await fetch(server.url(`/${simulationId}`), { headers: bearer() });
  assert.equal(response.status, 200);
  const preview = await response.json() as any;
  assert.equal(preview.chainId, RESOLVED.chainId);
  assert.deepEqual(preview.account, RESOLVED.account);
  assert.equal(preview.items.length, 3);
  assert.equal(preview.items[0].to, RESOLVED.steps[0]!.to);
  assert.equal(preview.warnings.length, 1);
  assert.equal(getExecutionTicket(simulationId), undefined);
});
test('prepared list shows the approved dry run with its items and gas', async () => {
  const response = await fetch(server.url('/'), { headers: bearer() });
  assert.equal(response.status, 200);
  const { prepared } = await response.json() as any;
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].simulationId, simulationId);
  assert.equal(prepared[0].chatId, CONTEXT.sessionId);
  assert.equal(prepared[0].chainId, RESOLVED.chainId);
  assert.equal(prepared[0].items.length, 3);
  assert.equal(prepared[0].items[0].to, RESOLVED.steps[0]!.to);
});
test('another user and a superseded attempt cannot be read as an approved preview', async () => {
  execute('UPDATE transaction_attempts SET user_id = ? WHERE id = ?', ['other-user', attemptId]);
  assert.equal((await fetch(server.url(`/${simulationId}`), { headers: bearer() })).status, 404);
  assert.deepEqual(((await (await fetch(server.url('/'), { headers: bearer() })).json()) as any).prepared, []);
  execute("UPDATE transaction_attempts SET user_id = ?, status = 'superseded' WHERE id = ?", [CONTEXT.userId, attemptId]);
  assert.equal((await fetch(server.url(`/${simulationId}`), { headers: bearer() })).status, 404);
  assert.deepEqual(((await (await fetch(server.url('/'), { headers: bearer() })).json()) as any).prepared, []);
});
