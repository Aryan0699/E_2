import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { llmFromEnv, withModelCredential } from '../../../src/contracts/llm.js';
import { buildContract, type BuildRequest } from '../../../src/contracts/pipeline.js';
import { ragClientFromEnv } from '../../../src/contracts/rag.js';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from '../../helpers.js';

test('redaction off sends restored values to extraction and RAG, and blocks unresolved references', async (t) => {
  const config = testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  t.after(() => closeDatabase());
  const previous = process.env['CONTRACT_LLM_REDACTION'];
  process.env['CONTRACT_LLM_REDACTION'] = 'off';
  t.after(() => {
    if (previous === undefined) delete process.env['CONTRACT_LLM_REDACTION'];
    else process.env['CONTRACT_LLM_REDACTION'] = previous;
  });

  // Dummy values only; capture actual HTTP bodies without contacting external services.
  const address = '0x2222222222222222222222222222222222222222';
  const restored = `Build an escrow named Cedar Escrow holding 1.25 ETH for seller ${address}.`;
  const request: BuildRequest = {
    mode: 'llm_judge', tool: 'custom', chainId: 11155111,
    owner: '0x1111111111111111111111111111111111111111', userId: 'test-user', sessionId: 'test-chat',
    userText: 'Build an escrow named <Placeholder_Person_name1> holding <Placeholder_Number1> ETH for seller <Placeholder_Public_address1>.',
    custom: { name: 'Cedar Escrow', description: restored },
    placeholderValues: {
      '<Placeholder_Person_name1>': 'Cedar Escrow',
      '<Placeholder_Number1>': '1.25',
      '<Placeholder_Public_address1>': address,
    },
  };
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    calls.push({ url: target, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    if (target === 'https://model.example/v1/responses') {
      return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({
        requirements: [{ text: restored, quote: restored }], ambiguities: [],
      }) }] }] });
    }
    assert.equal(target, 'https://rag.example/jobs');
    return Response.json({});
  });
  const logs: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => { logs.push(String(chunk)); return true; });
  const deps = {
    llm: llmFromEnv({}),
    rag: ragClientFromEnv({ RAG_SERVICE_URL: 'https://rag.example', RAG_SERVICE_TOKEN: 'test-token' }),
    requireIntentCheck: true, allowRagOnMainnet: false,
  };
  const run = (input: BuildRequest) => withModelCredential({
    apiKey: 'test-key', baseURL: 'https://model.example/v1', model: 'test-model', api: 'responses',
  }, () => buildContract(input, deps));

  const result = await run(request);
  assert.equal(result.status, 'generating');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.body['input'], [
    { role: 'developer', content: 'Return a valid JSON object.' },
    { role: 'user', content: `User request:\n${restored}` },
  ]);
  assert.equal(calls[1]?.body['request_text'], restored);
  assert.deepEqual(calls[1]?.body['spec'], request.custom);
  for (const call of calls) {
    // Extraction's system instructions deliberately describe placeholder syntax.
    const payload = call.body['input'] ?? call.body;
    assert.doesNotMatch(JSON.stringify(payload), /<[A-Za-z_]+\d+>/);
  }
  const diagnostic = logs.find(line => line.includes('contract input |'))!;
  assert.equal(diagnostic, '[pipeline] contract input | resolvedReferences=3 unresolvedReferences=0 redaction=off\n');
  for (const value of ['Cedar Escrow', '1.25', address]) assert.ok(!diagnostic.includes(value));

  calls.length = 0;
  logs.length = 0;
  const blocked = await run({ ...request, placeholderValues: { '<Placeholder_Number1>': '1.25' } });
  assert.equal(blocked.status, 'needs_fix');
  assert.equal(calls.length, 0, 'unresolved references must block both outgoing HTTP calls');
  assert.ok(logs.includes('[pipeline] contract input | resolvedReferences=1 unresolvedReferences=2 redaction=off\n'));
});
