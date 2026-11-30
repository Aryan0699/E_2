import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, closeDatabase, execute, queryOne } from '../../../core/src/db/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../../core/test/helpers.js';
import { CoreDbStateStore } from '../src/adapters/core-db-store.js';
import { DbWorkflowStore, type WorkflowState } from '../src/planned/store.js';
import { recoverInterruptedRuns } from '../../../core/src/chat/chat-sessions.js';

test('durable checkpoints preserve active scope/history, root ownership, lease exclusion and verified progress across reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'planned-state-'));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  try {
    initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
    const messages = new CoreDbStateStore({ coreRoot: '.', ownsDatabase: false });
    messages.ensureSession('chat'); execute("UPDATE agent_sessions SET user_id='u' WHERE id='chat'");
    const id = messages.createRun('chat', 'Original <Placeholder_Number1>');
    const state: WorkflowState = { version: 1, id, host: { userId: 'u', chatSessionId: 'chat', turnId: 'turn', firewall: { verdict: 'ALLOW', traceId: 't' } },
      originalRequest: 'Original <Placeholder_Number1>', plan: { organizedRequest: 'Organized', mode: 'send', constraints: [], subtasks: [] },
      stages: [{ id: 's1', taskId: `${id}:s1`, task: 'Done', dependsOn: [], completionCriteria: 'Settled', status: 'completed', summary: 'Verified confirmed',
        transactions: [{ stepIndex: 1, status: 'confirmed', reasonCode: null }] },
      { id: 's2', taskId: `${id}:s2`, task: 'Active', dependsOn: ['s1'], completionCriteria: 'Answer', status: 'awaiting_user', summary: '', conversation: [{ role: 'user', content: 'Sanitized context' }] }],
      index: 1, status: 'awaiting_user', clarifications: [], initialHistory: [], question: 'What amount?', questionsAsked: 1, revisions: 0, updatedAt: 1 };
    const db = new DbWorkflowStore(); db.save(state);
    assert.equal(db.latest('chat','other-user'), null);
    assert.equal(db.claim(id), true); db.save(state); assert.equal(db.claim(id), false); db.release(id);
    assert.equal(recoverInterruptedRuns(), 0, 'planned runs retain their own recovery checkpoints');
    closeDatabase();
    initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
    const reopened = new DbWorkflowStore(); reopened.resetLeases();
    const saved = reopened.latest('chat','u')!;
    assert.equal(saved.index, 1); assert.equal(saved.stages[0]?.transactions?.[0]?.status, 'confirmed');
    assert.equal(saved.stages[1]?.conversation?.length, 1);
    assert.equal(queryOne<{status: string}>("SELECT status FROM agent_steps WHERE run_id=? AND step_id='s1'", [id])?.status, 'success');
    assert.equal(reopened.claim(id), true); reopened.release(id);
  } finally { closeDatabase(); fs.rmSync(dir, {recursive: true, force: true}); }
});
