import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { AttachmentStore } from '../../../src/chat/attachment-store.js';
import { createChatSession } from '../../../src/chat/chat-sessions.js';
import { closeDatabase, execute, initDatabase, query } from '../../../src/db/index.js';
import { chatHistoryRepository } from '../../../src/repositories/chat-history.repository.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';
import { setConfig } from '../../../src/config/env.js';

afterEach(() => { closeDatabase(); setConfig(null); });

test('AttachmentStore encrypts on disk, lists by turn, reads for owner only, and cleans up on chat delete', async (t) => {
  const dir = tempDir(t);
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider() });

  const attachmentsDir = path.join(dir, 'attachments');
  const store = new AttachmentStore({
    directory: attachmentsDir,
    keyProvider: new StaticKeyProvider('01'.repeat(32)),
  });

  const chatId = createChatSession('alice');
  const pngBytes = Buffer.from('fake-png-content-12345');
  const pdfBytes = Buffer.from('%PDF-1.4 fake pdf content');

  const saved = await store.saveTurnAttachments({
    userId: 'alice',
    chatSessionId: chatId,
    turnId: 'turn-1',
    items: [
      { filename: '../secret/receipt.png', mimeType: 'image/png', data: pngBytes },
      { filename: 'invoice.pdf', mimeType: 'application/pdf', data: pdfBytes },
    ],
  });

  assert.equal(saved.length, 2);
  assert.equal(saved[0]!.filename, 'receipt.png');
  assert.equal(saved[1]!.filename, 'invoice.pdf');

  // Verify stored files are encrypted (not plaintext) on disk.
  const filesOnDisk = fs.readdirSync(attachmentsDir);
  assert.equal(filesOnDisk.length, 2);
  for (const f of filesOnDisk) {
    const raw = fs.readFileSync(path.join(attachmentsDir, f));
    assert.equal(raw.includes(pngBytes), false);
    assert.equal(raw.includes(pdfBytes), false);
  }

  // listByTurns returns metadata for matching turns.
  const byTurn = store.listByTurns('alice', chatId, ['turn-1', 'turn-other']);
  assert.equal(byTurn.get('turn-1')?.length, 2);
  assert.equal(byTurn.get('turn-other'), undefined);

  // Owner can decrypt and read; other user gets null.
  const readPng = await store.readForUser(saved[0]!.id, 'alice');
  assert.ok(readPng);
  assert.deepEqual(readPng.data, pngBytes);
  assert.equal(await store.readForUser(saved[0]!.id, 'bob'), null);

  // The cleanup records must survive a restart before the async delete handler runs.
  const deleted = chatHistoryRepository.deleteSession({
    sessionId: chatId,
    userId: 'alice',
    includeTransactions: false,
  });
  assert.equal(deleted.kind, 'deleted');
  if (deleted.kind === 'deleted') {
    assert.equal(deleted.attachmentKeys?.length, 2);
    assert.equal(query('SELECT * FROM chat_attachment_deletes').length, 2);
    const restarted = new AttachmentStore({ directory: attachmentsDir, keyProvider: new StaticKeyProvider('01'.repeat(32)) });
    assert.equal(await restarted.flushPendingDeletes(), 2);
  }
  assert.equal(fs.readdirSync(attachmentsDir).length, 0);
  assert.equal(query('SELECT * FROM chat_attachments').length, 0);
  assert.equal(query('SELECT * FROM chat_attachment_deletes').length, 0);
});

test('AttachmentStore uses configured file keys and decrypts attachments after restart', async (t) => {
  const dir = tempDir(t);
  const keyDir = path.join(dir, 'keys');
  const config = testConfig({
    APP_DB_PATH: path.join(dir, 'app.db'), DB_KEY_BACKEND: 'file', DB_KEY_DIR: keyDir,
  });
  setConfig(config);
  initDatabase({ config });
  const options = { directory: path.join(dir, 'attachments') };
  const store = new AttachmentStore(options);
  const data = Buffer.from('container attachment');
  const saved = await store.saveTurnAttachments({
    userId: 'alice', chatSessionId: createChatSession('alice'), turnId: 'turn-1',
    items: [{ mimeType: 'text/plain', data }],
  });
  const restarted = new AttachmentStore(options);
  assert.deepEqual((await restarted.readForUser(saved[0]!.id, 'alice'))?.data, data);
  // Database and attachments must have separate persisted encryption keys.
  assert.equal(fs.readdirSync(keyDir).length, 2);
});

test('persisted attachments count after restart and a rejected save leaves no extra files', async (t) => {
  const dir = tempDir(t);
  initDatabase({ config: testConfig({ APP_DB_PATH: path.join(dir, 'app.db') }), keyProvider: new StaticKeyProvider() });
  const options = { directory: path.join(dir, 'attachments'), keyProvider: new StaticKeyProvider('03'.repeat(32)) };
  const chatId = createChatSession('alice');
  const otherChatId = createChatSession('alice');
  const item = { mimeType: 'image/png' as const, data: Buffer.from('file') };

  const store = new AttachmentStore(options);
  await store.saveTurnAttachments({ userId: 'alice', chatSessionId: chatId, turnId: 'old', items: Array(9).fill(item) });
  const restarted = new AttachmentStore(options);
  const results = await Promise.allSettled(['concurrent-a', 'concurrent-b'].map((turnId) =>
    restarted.saveTurnAttachments({ userId: 'alice', chatSessionId: chatId, turnId, items: [item] }),
  ));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((results.find((result) => result.status === 'rejected')?.reason as { code: string }).code, 'SESSION_ATTACHMENT_LIMIT');
  assert.equal(fs.readdirSync(options.directory).length, 10);

  execute('UPDATE chat_attachments SET size_bytes = ? WHERE user_id = ?', [5 * 1024 * 1024, 'alice']);
  await assert.rejects(
    restarted.saveTurnAttachments({ userId: 'alice', chatSessionId: otherChatId, turnId: 'other', items: [item] }),
    { code: 'USER_ATTACHMENT_STORAGE_LIMIT' },
  );
  assert.equal(fs.readdirSync(options.directory).length, 10);
  assert.equal(query('SELECT * FROM chat_attachment_deletes').length, 0);
});

test('AttachmentStore retryable cleanup flushes pending deletes', async (t) => {
  const dir = tempDir(t);
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, keyProvider: new StaticKeyProvider() });

  const attachmentsDir = path.join(dir, 'attachments');
  const store = new AttachmentStore({
    directory: attachmentsDir,
    keyProvider: new StaticKeyProvider('02'.repeat(32)),
  });

  // Simulate a pending delete row whose file is already gone (ENOENT -> clears queue)
  execute(
    'INSERT INTO chat_attachment_deletes (storage_key, attempts, created_at) VALUES (?, 1, ?)',
    ['11111111-1111-1111-1111-111111111111', Date.now()],
  );
  const flushed = await store.flushPendingDeletes();
  assert.equal(flushed, 1);
  assert.equal(query('SELECT * FROM chat_attachment_deletes').length, 0);
});
