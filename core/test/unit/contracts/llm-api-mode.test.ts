import assert from 'node:assert/strict';
import { test } from 'node:test';
import { llmFromEnv, withModelCredential } from '../../../src/contracts/llm.js';

test('a saved Responses credential routes contract JSON calls to /responses', async (t) => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url: String(url), body });
    if (!/json/i.test(JSON.stringify(body['input']))) {
      return Response.json({ error: { message: "Response input messages must contain the word 'json'." } }, { status: 400 });
    }
    return Response.json({ output: [{ content: [{ type: 'output_text', text: '{"ok":true}' }] }] });
  }) as typeof fetch;
  const result = await withModelCredential({ apiKey: 'test-key', baseURL: 'https://example.com/v1', model: 'test-model', api: 'responses' },
    () => llmFromEnv({}).json<{ ok: boolean }>('Extract the escrow requirements.', 'The buyer deposits ETH.'));
  assert.deepEqual(result, { ok: true });
  assert.equal(requests[0]?.url, 'https://example.com/v1/responses');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.body['instructions'], 'Extract the escrow requirements.');
  assert.deepEqual(requests[0]?.body['input'], [
    { role: 'developer', content: 'Return a valid JSON object.' },
    { role: 'user', content: 'The buyer deposits ETH.' },
  ]);
  assert.deepEqual(requests[0]?.body['text'], { format: { type: 'json_object' } });
  assert.equal(requests[0]?.body['messages'], undefined);
});

test('an OpenAI key without a model does not inherit the server provider model', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let model: unknown;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    model = (JSON.parse(String(init?.body)) as { model: unknown }).model;
    return Response.json({ output: [{ content: [{ type: 'output_text', text: '{"ok":true}' }] }] });
  }) as typeof fetch;
  await withModelCredential({ apiKey: 'test-key', api: 'responses' },
    () => llmFromEnv({ CONTRACT_LLM_MODEL: 'openai/gpt-oss-20b' }).json('Return JSON', 'hello'));
  assert.equal(model, 'gpt-5-mini');
});
