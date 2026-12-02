// In-chat Analyze / Deploy + the RAG stand-ins: private data and source code never reach an LLM, and the deploy plan
// the user confirmed cannot be swapped or altered.
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { handleContractChat, parseArgs } from '../../../src/chat/contract-chat.js';
import { createChatSession } from '../../../src/chat/chat-sessions.js';
import type { LlmGuard } from '../../../src/contracts/analyze.js';
import { flowMessages, getFlow, userDeployAllowed } from '../../../src/contracts/chat_flow_store.js';
import type { JsonLlm } from '../../../src/contracts/llm.js';
import { getArtifact } from '../../../src/contracts/store.js';
import { applyOutbound, identifierFor, numericValue, planSurrogates, restoreSource } from '../../../src/contracts/surrogates.js';
import { asksForHiddenValue } from '../../../src/contracts/rag.js';
import { APP_MIGRATIONS, closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

const OWNER = '0x1111111111111111111111111111111111111111';
const PRIVATE_NAME = 'Shreya';
const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
// SECRET_COMMENT_MARKER
contract ShreyaVault is Ownable {
    uint256 private secretFee = 42; // SECRET_INLINE_MARKER
    constructor(address initialOwner) Ownable(initialOwner) {}
    function payShreya() external payable {}
}`;

afterEach(() => closeDatabase());
function openDb(t: Parameters<typeof tempDir>[0]) {
  initDatabase({ config: testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') }), keyProvider: new StaticKeyProvider(), migrations: APP_MIGRATIONS });
}

/** Records every LLM input; the guard stands in for the firewall, replacing the private name with a placeholder. */
function spies() {
  const llmSeen: string[] = [];
  const guardSeen: string[] = [];
  const llm: JsonLlm = {
    async json<T>(system: string, user: string): Promise<T> {
      llmSeen.push(system, user);
      return { overview: 'A vault for <Name1>.', functions: [], events: [], cautions: [], verdict: 'matches', summary: 'ok <Name1>', checks: [{ expected: 'owner', observed: 'owner()', result: 'pass', whyItMatters: '' }], unexpected: [] } as T;
    },
  };
  const guard: LlmGuard = {
    async protect(text) {
      guardSeen.push(text);
      return { text: text.split(PRIVATE_NAME).join('<Name1>'), restore: (s) => s.split('<Name1>').join(PRIVATE_NAME) };
    },
  };
  return { llm, guard, llmSeen, guardSeen, deps: { llm, guard, scanner: null, allowOnMainnet: false } };
}

const assertNoLeak = (seen: string[]) => {
  const all = seen.join('\n');
  for (const secret of ['SECRET_COMMENT_MARKER', 'SECRET_INLINE_MARKER', PRIVATE_NAME, OWNER.slice(2)]) {
    assert.ok(!all.includes(secret), `LLM input leaked: ${secret}`);
  }
};

test('analyze in chat: comments never reach the LLM; private names are sanitized; context has no code', async (t) => {
  openDb(t);
  const s = spies();
  const chat = createChatSession('u1');
  const first = await handleContractChat({ userId: 'u1', sessionId: chat, text: '(contract code)', code: SOURCE, action: 'analyze' }, s.deps);
  assert.ok(first.handled && 'question' in first && first.question);
  assert.equal(getFlow('u1', chat)?.stage, 'awaiting_expected');

  const second = await handleContractChat({ userId: 'u1', sessionId: chat, text: `Only ${PRIVATE_NAME} can withdraw`, action: 'analyze' }, s.deps);
  assert.ok(second.handled);
  const flow = getFlow('u1', chat)!;
  assert.equal(flow.stage, 'done');
  assertNoLeak(s.llmSeen);
  // The follow-up context the agent may see: sanitized, never code.
  assert.ok(flow.contextText && !flow.contextText.includes('pragma') && !flow.contextText.includes(PRIVATE_NAME));
  const followUp = await handleContractChat({ userId: 'u1', sessionId: chat, text: 'why is that risky?', action: 'analyze' }, s.deps);
  assert.deepEqual(followUp, { handled: false, contractContext: flow.contextText });
  // The transcript for the owner never contains the code.
  assert.ok(flowMessages('u1', chat).every((m) => !m.content.includes('pragma solidity')));
});

test('deploy in chat: args locally, yes-synonym confirms, plan is hash-pinned and tamper-proof', async (t) => {
  openDb(t);
  const s = spies();
  const chat = createChatSession('u1');
  const base = { userId: 'u1', sessionId: chat, walletAddress: OWNER, walletChainId: 11155111 };
  const a = await handleContractChat({ ...base, text: '(contract code)', code: SOURCE, action: 'deploy' }, s.deps);
  assert.ok(a.handled && 'question' in a);
  assert.equal(getFlow('u1', chat)?.stage, 'awaiting_args');
  await handleContractChat({ ...base, text: 'me', action: 'deploy' }, s.deps);
  const flow = getFlow('u1', chat)!;
  assert.equal(flow.stage, 'awaiting_confirm');
  const artifact = getArtifact(flow.artifactId!, 'u1')!;
  assert.equal(artifact.origin, 'user');
  assert.equal(userDeployAllowed('u1', chat, artifact.id, artifact.steps), false, 'not before the user says yes');

  const yes = await handleContractChat({ ...base, text: 'ok bro', action: 'deploy' }, s.deps);
  assert.ok(yes.handled && 'deploy' in yes);
  assert.equal(userDeployAllowed('u1', chat, artifact.id, artifact.steps), true);
  assert.equal(userDeployAllowed('u2', chat, artifact.id, artifact.steps), false, 'another user');
  // Tampering with the stored plan breaks the pin.
  execute("UPDATE contract_artifacts SET steps_json = replace(steps_json, '0x', '0x00') WHERE id = ?", [artifact.id]);
  const changed = getArtifact(artifact.id, 'u1')!;
  assert.equal(userDeployAllowed('u1', chat, changed.id, changed.steps), false);
  assertNoLeak(s.llmSeen);
});

test('constructor using msg.sender is refused in chat with the fix', async (t) => {
  openDb(t);
  const s = spies();
  const chat = createChatSession('u1');
  const bad = SOURCE.replace('constructor(address initialOwner) Ownable(initialOwner) {}', 'constructor() Ownable(msg.sender) {}');
  const r = await handleContractChat({ userId: 'u1', sessionId: chat, walletAddress: OWNER, walletChainId: 11155111, text: 'x', code: bad, action: 'deploy' }, s.deps);
  assert.ok(r.handled && 'text' in r && /initialOwner/.test(r.text));
  assert.equal(getFlow('u1', chat)?.stage, 'done');
});

test('RAG stand-ins: no real name/address leaves; restore only inside string literals, escaped', () => {
  const values = { '<Placeholder_Contact_name1>': 'Shreya', '<Placeholder_Public_address1>': OWNER, '<Placeholder_Number2>': '2' };
  const plan = planSurrogates(values);
  const out = applyOutbound({ request_text: 'A <Placeholder_Number2>% tax paid to <Placeholder_Public_address1> named <Placeholder_Contact_name1>', spec: { name: 'Shreya Coin' } }, plan);
  const json = JSON.stringify(out.value);
  assert.ok(!json.includes('Shreya') && !json.toLowerCase().includes(OWNER.slice(2)), json);
  assert.ok(json.includes('<Placeholder_Number2>% tax') && !json.includes('2% tax'), 'numbers stay placeholders in text');
  assert.deepEqual(plan.bindings, [{ token: '<Placeholder_Number2>', identifier: 'PH_NUMBER_2', value: '2' }]);
  const standIn = plan.outbound['<Placeholder_Public_address1>']!;
  const generated = `contract Value1 { string n = "Value1 Coin"; address a = ${standIn}; }`;
  const restored = restoreSource(generated, plan);
  assert.ok(restored.includes('"Shreya Coin"') && restored.includes(`contract Value1`), 'identifiers keep the stand-in');
  assert.ok(restored.toLowerCase().includes(OWNER.slice(2)));
  const evil = planSurrogates({ '<Placeholder_Contact_name1>': 'x"; selfdestruct(payable(0)); "' });
  assert.ok(restoreSource('string s = "Value1";', evil).includes('\\"; selfdestruct'), 'quotes are escaped');
});

test('parseArgs keeps quoted commas and arrays together', () => {
  assert.deepEqual(parseArgs('me, 1000, "My, Token", [1,2]'), ['me', '1000', 'My, Token', '[1,2]']);
  assert.deepEqual(parseArgs('["me", 5]'), ['me', '5']);
});

test('hidden values: identifiers, numbers, and no clarifying question about a given value', () => {
  assert.equal(identifierFor('<Placeholder_Number7>'), 'PH_NUMBER_7');
  assert.equal(identifierFor('<Placeholder_Eth_amount12>'), 'PH_ETH_AMOUNT_12');
  assert.equal(numericValue('1,000.5'), '1000.5');
  assert.equal(numericValue('4%'), '4');
  assert.equal(numericValue('two'), null);
  const text = 'A DAO with <Placeholder_Number7>% quorum and a voting period of <Placeholder_Number3> days';
  assert.ok(asksForHiddenValue('What quorum percentage should be used?', text));
  assert.ok(asksForHiddenValue('How long is the voting period?', text));
  assert.ok(asksForHiddenValue('Is <Placeholder_Number7> a percent?', text));
  assert.ok(!asksForHiddenValue('Who can create proposals?', text));
  assert.ok(!asksForHiddenValue('What token is used for voting power?', text));
});
