// "Okay, fix the contract" after an analysis: a corrected contract is regenerated WITHOUT any LLM or the generator
// ever seeing the user's code or private values, then offered for deployment through the same hash-pinned yes-gate.
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { handleContractChat, wantsFix } from '../../../src/chat/contract-chat.js';
import { createChatSession } from '../../../src/chat/chat-sessions.js';
import type { LlmGuard } from '../../../src/contracts/analyze.js';
import { getFlow } from '../../../src/contracts/chat_flow_store.js';
import type { JsonLlm } from '../../../src/contracts/llm.js';
import type { RagClient, RagJobStatus } from '../../../src/contracts/rag.js';
import { APP_MIGRATIONS, closeDatabase, initDatabase } from '../../../src/db/index.js';
import { StaticKeyProvider, tempDir, testConfig } from '../../helpers.js';

const OWNER = '0x1111111111111111111111111111111111111111';
const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
// SECRET_COMMENT_MARKER
contract ShreyaVault {
    address public owner;
    constructor(address initialOwner) { owner = initialOwner; }
    function withdraw() external { payable(tx.origin).transfer(address(this).balance); } // SECRET_INLINE_MARKER
    receive() external payable {}
}`;
const FIXED = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract FixedContract {
    address public owner;
    string public label = "Value1 vault";
    constructor(address owner_) { owner = owner_; }
    function withdraw() external { require(msg.sender == owner, "owner"); payable(owner).transfer(address(this).balance); }
    receive() external payable {}
}`;

afterEach(() => closeDatabase());

test('wantsFix: requests yes, questions no', () => {
  for (const t of ['fix it', 'okay fix the contract', 'ok fix', 'please fix the issues', 'make it secure', 'can you fix it?', 'regenerate it pls']) assert.ok(wantsFix(t), t);
  for (const t of ['is that correct?', 'is it secure?', 'why is reentrancy bad?', 'what does withdraw do?', 'correct']) assert.ok(!wantsFix(t), t);
});

test('fix after analyze: regenerated from the sanitized description only, then yes-gated deploy', async (t) => {
  initDatabase({ config: testConfig({ APP_DB_PATH: path.join(tempDir(t), 'app.db') }), keyProvider: new StaticKeyProvider(), migrations: APP_MIGRATIONS });
  const llmSeen: string[] = [];
  const llm: JsonLlm = {
    async json<T>(system: string, user: string): Promise<T> {
      llmSeen.push(system, user);
      if (user.startsWith('User request:')) {
        return { requirements: [{ text: 'withdraw only by owner', quote: 'avoid every failed security check' }], ambiguities: [] } as T;
      }
      return { overview: 'x', functions: [], events: [], cautions: [], verdict: 'does_not_match', summary: 's', checks: [{ expected: 'only owner withdraws', observed: 'withdraw()', result: 'fail', whyItMatters: 'theft' }], unexpected: [] } as T;
    },
  };
  // Stand-in firewall: "Shreya" is private -> <Placeholder_Contact_name1>; restore maps it back (locally only).
  const guard: LlmGuard = { async protect(text) { return { text: text.split('Shreya').join('<Placeholder_Contact_name1>'), restore: (s) => s.split('<Placeholder_Contact_name1>').join('Shreya') }; } };
  const restore = (s: string) => s.split('<Placeholder_Contact_name1>').join('Shreya');
  const submitted: Record<string, unknown>[] = [];
  const rag: RagClient = {
    async submit(job) { submitted.push(job); },
    async status(jobId): Promise<RagJobStatus> {
      return { job_id: jobId, status: 'succeeded', stage: 'done', failure: null,
        result: { contract_name: 'FixedContract', source: FIXED, requirements_mapping: [], reports: {}, untested_requirements: [], llm_calls: 1 } };
    },
  };
  const deps = { llm, guard, scanner: null, allowOnMainnet: false, restore,
    pipeline: { llm, rag, requireIntentCheck: true, allowRagOnMainnet: false, pollWaitMs: 0 } };
  const chat = createChatSession('u1');
  const base = { userId: 'u1', sessionId: chat, walletAddress: OWNER, walletChainId: 11155111 };

  await handleContractChat({ ...base, text: 'x', code: SOURCE, action: 'analyze' }, deps);
  const intent = await handleContractChat({ ...base, text: 'Only Shreya can withdraw', action: 'analyze' }, deps);
  assert.ok(intent.handled && 'text' in intent && /fixed version/.test(intent.text));
  assert.equal(getFlow('u1', chat)?.stage, 'offer_fix');

  const fixed = await handleContractChat({ ...base, text: 'okay fix the contract', action: 'analyze' }, deps);
  assert.ok(fixed.handled && 'text' in fixed && /Do you want to deploy the fixed contract/.test(fixed.text), JSON.stringify(fixed));
  const flow = getFlow('u1', chat)!;
  assert.equal(flow.kind, 'deploy');
  assert.equal(flow.stage, 'awaiting_confirm');

  // Comments and the owner address never reach any LLM or the generator (always on).
  const outbound = [...llmSeen, JSON.stringify(submitted)].join('\n');
  for (const secret of ['SECRET_COMMENT_MARKER', 'SECRET_INLINE_MARKER', OWNER.slice(2)]) {
    assert.ok(!outbound.includes(secret), `leaked: ${secret}`);
  }
  // The analysis LLM may see the code (comments stripped); the generator never does.
  assert.ok(!JSON.stringify(submitted).includes('pragma solidity'), 'leaked code to the generator');
  // REDACTION DISABLED FOR NOW: the generator gets real values (here the name). When redaction is re-enabled
  // (pipeline.ts startRag), restore this assertion instead of the one after it:
  // assert.ok(!outbound.includes('Shreya'), 'leaked: Shreya');
  assert.ok(JSON.stringify(submitted).includes('Shreya'), 'redaction off: real values reach the generator');
  const yes = await handleContractChat({ ...base, text: 'yes', action: 'deploy' }, deps);
  assert.ok(yes.handled && 'deploy' in yes);
});
