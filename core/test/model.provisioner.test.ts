import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { FirewallError } from '../src/firewall/index.js';
import { ensureInjectionModel } from '../src/firewall/modelProvisioner.js';
import { TEST_DIR, tempDir, testConfig, testLogger } from './helpers.js';

const REVISION = 'a'.repeat(40);

function options(t: Parameters<typeof tempDir>[0], extra: Record<string, string> = {}) {
  const modelDir = path.join(tempDir(t), 'models', 'horizon');
  const config = testConfig({
    VAULT_DB_PATH: '/unused/vault.db',
    FIREWALL_PROJECT_DIR: path.join(TEST_DIR, 'fixtures'),
    FIREWALL_AUTO_DOWNLOAD_MODEL: 'true',
    FIREWALL_MODEL_DOWNLOAD_MODULE: 'fake_download_models',
    FIREWALL_MODEL_REVISION: REVISION,
    INPUT_GUARDRAILS_MODEL_PATH: modelDir,
    INPUT_GUARDRAILS_CLASSIFIER_BACKEND: 'horizon',
    ...extra,
  });
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', ...config.firewall.passthroughEnv };
  return {
    modelDir,
    logger: testLogger(config),
    opts: { pythonBin: config.firewall.pythonBin, cwd: config.firewall.projectDir, env, model: config.firewall.model },
  };
}

test('downloads the pinned revision when the model is missing', async (t) => {
  const { modelDir, opts, logger } = options(t);
  const result = await ensureInjectionModel(opts, logger);
  assert.deepEqual(result, { status: 'downloaded', revision: REVISION });
  assert.equal(JSON.parse(fs.readFileSync(path.join(modelDir, 'guardrails-model.json'), 'utf8')).revision, REVISION);

  // Second start: present, no download.
  assert.deepEqual(await ensureInjectionModel(opts, logger), { status: 'present', revision: REVISION });
});

test('refuses an installed model with a different revision', async (t) => {
  const { modelDir, opts, logger } = options(t);
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'guardrails-model.json'), JSON.stringify({ revision: 'b'.repeat(40) }));
  await assert.rejects(ensureInjectionModel(opts, logger), (e: unknown) => e instanceof FirewallError && e.code === 'MODEL_REVISION_MISMATCH');
});

test('reports a failed download with its reason code', async (t) => {
  const { opts, logger } = options(t, { INPUT_GUARDRAILS_FAKE_DOWNLOAD_FAIL: '1' });
  await assert.rejects(ensureInjectionModel(opts, logger), (e: unknown) => e instanceof FirewallError && e.code === 'MODEL_DOWNLOAD_FAILED');
});

test('does nothing when auto-download is disabled', async (t) => {
  const { opts, logger } = options(t, { FIREWALL_AUTO_DOWNLOAD_MODEL: 'false' });
  assert.deepEqual(await ensureInjectionModel(opts, logger), { status: 'skipped' });
});

test('skips the Hugging Face model entirely for the ollama backend', async (t) => {
  const { modelDir, opts, logger } = options(t, { INPUT_GUARDRAILS_CLASSIFIER_BACKEND: 'ollama' });
  assert.deepEqual(await ensureInjectionModel(opts, logger), { status: 'skipped' });
  assert.equal(fs.existsSync(modelDir), false);
});

test('defaults to the horizon backend, accepts ollama, and rejects unknown backends', (t) => {
  const { opts } = options(t, { INPUT_GUARDRAILS_CLASSIFIER_BACKEND: ' Ollama ' });
  assert.equal(opts.model.backend, 'ollama');
  assert.equal(testConfig({}).firewall.model.backend, 'horizon');
  assert.throws(() => testConfig({ INPUT_GUARDRAILS_CLASSIFIER_BACKEND: 'remote' }), /INPUT_GUARDRAILS_CLASSIFIER_BACKEND/);
});
