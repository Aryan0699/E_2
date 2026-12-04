/**
 * Cross-language integration: real PythonWorker supervision, real NDJSON
 * protocol, real Python StdioChannel + IpcVault + Stage 1/4, and real SQLCipher.
 * Stage 2/3 and Presidio are stubbed by test/fixtures/fake_firewall_worker.py.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createFirewallContainer } from '../src/container.js';
import { FirewallError } from '../src/firewall/index.js';
import { REPO_ROOT, StaticKeyProvider, TEST_DIR, tempDir, testConfig, testLogger } from './helpers.js';

function setup(t: Parameters<typeof tempDir>[0]) {
  const config = testConfig({
    VAULT_DB_PATH: path.join(tempDir(t), 'vault.db'),
    FIREWALL_PROJECT_DIR: path.join(TEST_DIR, 'fixtures'),
    FIREWALL_WORKER_MODULE: 'fake_firewall_worker',
    FIREWALL_STARTUP_TIMEOUT_MS: '20000',
    FIREWALL_REQUEST_TIMEOUT_MS: '20000',
    INPUT_GUARDRAILS_TEST_PACKAGE_DIR: path.join(REPO_ROOT, 'input_firewall'),
  });
  const container = createFirewallContainer(config, testLogger(config), {
    keyProvider: new StaticKeyProvider(), getContactNames: () => [],
  });
  t.after(() => container.close());
  return container;
}

test('stage 3 placeholders are committed after classification and returned as a safe prompt', async (t) => {
  const { firewall, vault } = setup(t);
  const health = await firewall.start();
  assert.equal(health.worker, 'ready');

  const first = await firewall.run({
    userId: 'u1',
    sessionId: 's1',
    walletAddress: '0x1111111111111111111111111111111111111111',
    promptId: 'p1',
    prompt: 'Send 5 ETH to alice.eth and 10 USDC to bob.eth',
  });
  assert.equal(first.verdict, 'ALLOW');
  assert.equal(first.sanitizedPrompt, 'Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> and <Placeholder_Number2> USDC to <Placeholder_Eth_name2>');
  assert.deepEqual(first.placeholders.map((p) => p.placeholder).sort(), ['<Placeholder_Eth_name1>', '<Placeholder_Eth_name2>', '<Placeholder_Number1>', '<Placeholder_Number2>']);

  const second = await firewall.run({ userId: 'u1', sessionId: 's1', walletAddress: '0x1111111111111111111111111111111111111111', promptId: 'p2', prompt: 'Now send 5 more to alice.eth' });
  assert.equal(second.sanitizedPrompt, 'Now send <Placeholder_Number3> more to <Placeholder_Eth_name3>');

  const rows = vault.listMappings({ userId: 'u1', sessionId: 's1', limit: 100 });
  assert.ok(rows.every((r) => r.wallet_address === '0x1111111111111111111111111111111111111111'));
  assert.deepEqual(
    rows.map((r) => [r.table, r.placeholder_name, r.placeholder_value, r.tag]).sort(),
    [
      ['placeholders', '<Placeholder_Eth_name1>', 'alice.eth', 'ethereum_name'],
      ['placeholders', '<Placeholder_Eth_name2>', 'bob.eth', 'ethereum_name'],
      ['placeholders', '<Placeholder_Eth_name3>', 'alice.eth', 'ethereum_name'],
      ['placeholders', '<Placeholder_Number1>', '5', 'number'],
      ['placeholders', '<Placeholder_Number2>', '10', 'number'],
      ['placeholders', '<Placeholder_Number3>', '5', 'number'],
    ],
  );
});

test('a crashed worker fails the in-flight request and is restarted on the next run', async (t) => {
  const { firewall } = setup(t);
  await firewall.start();
  await assert.rejects(
    firewall.run({ userId: 'u1', sessionId: 's1', prompt: '__CRASH_WORKER__' }),
    (e: unknown) => e instanceof FirewallError && e.code === 'WORKER_EXITED',
  );
  assert.equal((await firewall.health()).worker, 'crashed');

  const result = await firewall.run({ userId: 'u1', sessionId: 's1', prompt: 'pay 7 to dave.eth' });
  assert.equal(result.sanitizedPrompt, 'pay <Placeholder_Number1> to <Placeholder_Eth_name1>');
});

test('missing interpreter is reported with a clear startup error', async (t) => {
  const config = testConfig({
    VAULT_DB_PATH: path.join(tempDir(t), 'vault.db'),
    FIREWALL_PYTHON_BIN: '/nonexistent/python',
  });
  const container = createFirewallContainer(config, testLogger(config), {
    keyProvider: new StaticKeyProvider(), getContactNames: () => [],
  });
  t.after(() => container.close());
  await assert.rejects(container.firewall.start(), (e: unknown) => e instanceof FirewallError && e.code === 'PYTHON_NOT_FOUND');
});

test('combined debug view shows current accepted placeholder values without changing the sanitized result', async (t) => {
  const previous = process.env.CONSOLE_LOG_MODE;
  process.env.CONSOLE_LOG_MODE = 'debug';
  t.after(() => { if (previous === undefined) delete process.env.CONSOLE_LOG_MODE; else process.env.CONSOLE_LOG_MODE = previous; });
  const output: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string) => { output.push(String(chunk)); return true; });
  const { firewall } = setup(t);
  await firewall.start();
  const result = await firewall.run({ userId: 'u-debug', sessionId: 's-debug', promptId: 'p-debug', prompt: 'Send 5 ETH to alice.eth' });
  assert.equal(result.sanitizedPrompt, 'Send <Placeholder_Number1> ETH to <Placeholder_Eth_name1>');
  const text = output.join('');
  assert.match(text, /FIREWALL result/);
  assert.match(text, /injectionScore: 0/);
  assert.match(text, /"value": "alice.eth"/);
  assert.match(text, /"value": "5"/);
});
