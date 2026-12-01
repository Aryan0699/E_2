// The custom pipeline sees each clarification answer WITH its question, marked authoritative.
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { createChatSession } from '../../../src/chat/chat-sessions.js';
import { currentUserRequest } from '../../../src/contracts/store.js';
import { APP_MIGRATIONS, closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

afterEach(() => closeDatabase());

test('currentUserRequest pairs every answer with its question', (t) => {
  initDatabase({ config: testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') }), keyProvider: new StaticKeyProvider(), migrations: APP_MIGRATIONS });
  const chat = createChatSession('u1');
  execute("INSERT INTO agent_runs (id, session_id, user_message, status, started_at) VALUES ('r1', ?, 'Crowdfund with refunds if the goal fails', 'waiting', 1)", [chat]);
  execute(`INSERT INTO agent_messages (session_id, run_id, role, content, created_at) VALUES
    (?, 'r1', 'user', 'Crowdfund with refunds if the goal fails', 1),
    (?, 'r1', 'assistant', 'Should refunds be sent automatically to every backer, or should each backer claim their own?', 2),
    (?, 'r1', 'user', 'each backer claims', 3)`, [chat, chat, chat]);
  const text = currentUserRequest('u1', chat)!;
  assert.match(text, /^Crowdfund with refunds if the goal fails\n/);
  assert.match(text, /Question: Should refunds be sent automatically.*\nAnswer \(authoritative\): each backer claims/);
});
