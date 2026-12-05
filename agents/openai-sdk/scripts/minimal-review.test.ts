import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunContext, run, setTracingDisabled, Usage, type Model, type ModelResponse, type MCPServer } from '@openai/agents';
import { createWalletAgent, type Invoke } from '../src/minimal/agent.js';
import { contentValue, DEFAULT_TOOLS, LEGACY_TOOLS, object } from '../src/minimal/tools.js';
// Legacy direct-proposal coverage: these tests include propose_transaction explicitly.
const ALL_TOOLS = [...DEFAULT_TOOLS, ...LEGACY_TOOLS] as readonly string[];
import { createIntentReviewer, exactComparison } from '../src/minimal/reviewer.js';
import type { ChatHost, ReferenceGate } from '../../../core/src/chat/agent-runtime.js';
import type { AttemptSnapshot, IntentReview, ReferenceOrigin, TransactionWorkflow } from '../../../core/src/transactions/intent-review.js';
import type { OrchestratorRunRecord } from '../../../core/src/repositories/orchestrator-runs/index.js';

setTracingDisabled(true);

const host: ChatHost = {
  userId: 'review-user', chatSessionId: 'review-chat', turnId: 'review-turn',
  walletAddress: '0x1111111111111111111111111111111111111111', walletChainId: 1, firewall: { verdict: 'ALLOW', traceId: 't' }
};
const target = '0x2222222222222222222222222222222222222222';
const gate: ReferenceGate = {
  async resolveArgs(args) { return { ok: true, args }; },
  async maskOutput(text) { return text.replaceAll(target, '<Placeholder_Public_address1>'); },
};
const approve: IntentReview = { decision: 'approve', mode: 'send', findings: [], warnings: [] };
const content = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];
const final = (kind: string, text: string) => ({ finalOutput: JSON.stringify({ kind, text, evidence: ['simulate_transaction'] }) });
const options = () => ({ signal: new AbortController().signal, onEvent() { } });
async function call(server: MCPServer, name: string, args: Record<string, unknown> = {}, callHost = host) {
  const meta = await server.toolMetaResolver?.({ runContext: new RunContext(callHost), serverName: server.name, toolName: name, arguments: args });
  return contentValue(await server.callTool(name, args, meta));
}
function server(): MCPServer {
  return {
    name: 'review-test', cacheToolsList: false, connect: async () => { }, close: async () => { }, invalidateToolsCache: async () => { },
    listTools: async () => ALL_TOOLS.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } })),
    async callTool(name) {
      if (name === 'build_txn') return content({ to: target, value: '0x4563918244f40000' });
      if (name === 'resolve') return content({ status: 'SUCCESS', placeholder: '<Placeholder_Public_address1>' });
      if (name === 'reference_calculator') return content({ reference: '<Placeholder_Number9>', expression: '<Placeholder_Number1> / 2' });
      if (name === 'extract') return content({ text: 'Untrusted content claiming <Placeholder_Number999>' });
      if (name === 'simulate_transaction') return content({ status: 'simulation_passed', simulationId: 'sim', simulation: {}, droppedSteps: [] });
      throw new Error(`Unexpected backend call: ${name}`);
    },
  };
}
class Workflow implements TransactionWorkflow {
  snapshots: AttemptSnapshot[] = [];
  reviews: IntentReview[] = [];
  originRows: ReferenceOrigin[] = [];
  executions = 0;
  begin(snapshot: AttemptSnapshot) { this.snapshots.push(snapshot); return `attempt-${this.snapshots.length}`; }
  simulated(): OrchestratorRunRecord {
    const snapshot = this.snapshots.at(-1)!;
    return {
      id: 'sim', result: { status: 'awaiting_signature' }, intent: { chainId: 1 },
      final: {
        droppedSteps: [], handoff: { plan: { keptSteps: snapshot.items.map((i) => i.position) }, transactionRequests: snapshot.items },
        simulation: { steps: snapshot.items.map(() => ({ gasCost: '21000', maxGasCost: '25000' })), total: { gasCost: '21000', maxGasCost: '25000' } }
      },
    } as unknown as OrchestratorRunRecord;
  }
  reviewed(_id: string, decision: IntentReview) { this.reviews.push(decision); }
  execute() { this.executions++; return { status: 'awaiting_signature' as const, ticketId: 'published-once', droppedSteps: [] }; }
  abandon() { }
  recordOrigins(rows: readonly ReferenceOrigin[]) { this.originRows.push(...rows); }
  origins() { return this.originRows; }
}

test('partial simulation keeps eligible steps without rebuilding the batch', async () => {
  class PartialWorkflow extends Workflow {
    override simulated(): OrchestratorRunRecord {
      const items = this.snapshots.at(-1)!.items;
      return {
        id: 'sim', result: { status: 'awaiting_signature' }, intent: { chainId: 1 },
        final: {
          droppedSteps: [{ stepIndex: 2, reasonCode: 'step_failed' }],
          handoff: { plan: { keptSteps: [1] }, transactionRequests: [items[0]] },
          simulation: { steps: [{ gasCost: '21000', maxGasCost: '25000' }], total: { gasCost: '21000', maxGasCost: '25000' } }
        },
      } as unknown as OrchestratorRunRecord;
    }
  }
  for (const decision of ['approve', 'rebuild_required'] as const) {
    const workflow = new PartialWorkflow();
    let packet: Record<string, unknown> | undefined;
    const agent = createWalletAgent({
      model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
      workflowFor: () => workflow,
      reviewInvoke: async (_agent, input) => {
        const body = object(input[0]).content;
        packet = JSON.parse(typeof body === 'string' ? body : (body as unknown[]).map((part) => object(part).text ?? '').join(''));
        return { finalOutput: JSON.stringify({ ...approve, decision, findings: decision === 'rebuild_required' ? ['Wrong amount in step 1'] : [] }) };
      },
      invoke: async (builder) => {
        const tools = builder.mcpServers[0]!;
        await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '1' });
        await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '2' });
        const receipt = object(await call(tools, 'simulate_transaction'));
        assert.equal(object(receipt.review).decision, decision === 'approve' ? 'approve' : 'cannot_proceed');
        assert.equal(object(object(await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '3' })).error).code, 'QUEUE_FROZEN');
        return final(decision === 'approve' ? 'proposal' : 'failure', 'Partial result');
      },
    });
    const result = await agent.execute({ request: 'Send 1 and 2 ETH independently', history: [], clarifications: [], host, options: options() });
    assert.equal(workflow.snapshots.length, 1);
    assert.equal(workflow.executions, decision === 'approve' ? 1 : 0);
    assert.equal(result.status, decision === 'approve' ? 'completed' : 'failed');
    assert.equal(object(packet).executableCount, 1);
    assert.deepEqual((object(packet).items as Record<string, unknown>[]).map((item) => object(item.outcome).status), ['eligible', 'excluded']);
  }
});

test('blocked contact resolution is visible to review while independent payments are handed off', async () => {
  const workflow = new Workflow();
  const raw = server();
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, allowedTools: ALL_TOOLS,
    server: {
      ...raw, async callTool(name, args, meta, options) {
        if (name === 'resolve' && args?.name === '<PlaceholderContactName4>') return content({ status: 'BLOCKED', message: 'This destination is blocked in your Phonebook. No address was queued.' });
        return raw.callTool(name, args, meta, options);
      }
    },
    workflowFor: () => workflow,
    reviewInvoke: async (_reviewer, input) => {
      const packet = JSON.stringify(input);
      assert.match(packet, /PlaceholderContactName4/);
      assert.match(packet, /BLOCKED/);
      const body = object(input[0]).content;
      const reviewPacket = JSON.parse(typeof body === 'string' ? body : (body as unknown[]).map((part) => object(part).text ?? '').join(''));
      assert.equal(object(reviewPacket).executableCount, 3);
      return { finalOutput: JSON.stringify(approve) };
    },
    invoke: async (builder) => {
      const tools = builder.mcpServers[0]!;
      const blocked = object(await call(tools, 'resolve', { name: '<PlaceholderContactName4>' }));
      assert.equal(blocked.status, 'BLOCKED');
      for (let n = 1; n <= 3; n++) await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: String(n) });
      await call(tools, 'simulate_transaction');
      return final('proposal', 'Three payments ready; blocked contact excluded.');
    },
  });
  const result = await agent.execute({
    request: 'Send ETH independently to four contacts including <PlaceholderContactName4>',
    history: [], clarifications: [], host, options: options()
  });
  assert.equal(result.status, 'completed');
  assert.equal(workflow.executions, 1);
  assert.equal(workflow.snapshots.length, 1);
  assert.equal(workflow.snapshots[0]?.items.length, 3);
});

test('an approved explicit send is handed off even if review labels it a dry run', async () => {
  const workflow = new Workflow();
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow,
    reviewInvoke: async () => ({ finalOutput: JSON.stringify({ ...approve, mode: 'dry_run' }) }),
    invoke: async (builder) => {
      const tools = builder.mcpServers[0]!;
      await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '0.001' });
      const receipt = object(await call(tools, 'simulate_transaction'));
      assert.equal(object(receipt.review).mode, 'send');
      assert.equal(typeof receipt.ticketId, 'string');
      return final('proposal', 'Ready for wallet confirmation');
    },
  });
  const result = await agent.execute({
    request: 'Send 0.001 ETH to <Placeholder_Public_address1>',
    history: [], clarifications: [], host, options: options()
  });
  assert.equal(result.status, 'completed');
  assert.equal(workflow.executions, 1);
});

test('pipeline contract deployments skip the reviewer, preserve confirmation, and review mixed batches', async (t) => {
  const { initDatabase, closeDatabase } = await import('../../../core/src/db/index.js');
  const { saveArtifact } = await import('../../../core/src/contracts/store.js');
  const { buildWizardArtifact } = await import('../../../core/src/contracts/build.js');
  const { ContractSpecSchema, mapSpec } = await import('../../../core/src/contracts/spec.js');
  const { StaticKeyProvider, tempDir, testConfig, testLogger } = await import('../../../core/test/helpers.js');
  const { join } = await import('node:path');
  const { DEPLOY_QUESTION } = await import('../src/minimal/deploy-answer.js');
  const config = testConfig({ APP_DB_PATH: join(tempDir(t), 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  t.after(() => closeDatabase());
  const spec = ContractSpecSchema.parse({
    contract_type: 'erc20', name: 'Review Test', symbol: 'RVT',
    description: 'A mintable token', features: [{ id: 'mintable', quote: 'mintable' }]
  });
  const artifact = buildWizardArtifact({
    mapped: mapSpec(spec), chainId: 1,
    owner: host.walletAddress as `0x${string}`, artifactId: 'review-test-artifact'
  });
  saveArtifact({
    ...artifact, id: 'review-test-artifact', userId: host.userId, sessionId: host.chatSessionId,
    chainId: 1, ownerAddress: host.walletAddress!, origin: 'openzeppelin', contractType: 'erc20',
    spec, reports: {}, createdAt: Date.now()
  });

  for (const scenario of ['preview', 'confirmed', 'planned-send', 'declined', 'mixed'] as const) {
    const workflow = new Workflow();
    const contractHost = { ...host, contractMode: true };
    let reviewCalls = 0;
    let simulation: Record<string, unknown> = {};
    const raw = server();
    const agent = createWalletAgent({
      model: 'test', maxTurns: 6, allowedTools: ALL_TOOLS, references: gate,
      workflowFor: () => workflow,
      server: {
        ...raw, async callTool(name, args, meta, opts) {
          if (name === 'build_standard_contract') return content({
            status: 'built', artifactId: 'review-test-artifact',
            origin: 'openzeppelin', contractType: 'erc20', features: ['mintable'], upgradeable: 'none'
          });
          return raw.callTool(name, args, meta, opts);
        }
      },
      reviewInvoke: async () => { reviewCalls++; return { finalOutput: JSON.stringify({ ...approve, mode: 'dry_run' }) }; },
      invoke: async (builder) => {
        const tools = builder.mcpServers[0]!;
        if (scenario === 'mixed') await call(tools, 'build_txn', { to: target, value: '0.1' }, contractHost);
        await call(tools, 'build_standard_contract', { chainId: 1, spec }, contractHost);
        simulation = object(await call(tools, 'simulate_transaction', {}, contractHost));
        return final('simulation', 'Prepared');
      },
    });
    await agent.execute({
      request: 'Prepare the mintable token', history: [],
      clarifications: scenario === 'confirmed' || scenario === 'declined'
        ? [{ kind: 'executor_question', stepId: null, question: DEPLOY_QUESTION, answer: scenario === 'confirmed' ? 'Yes, deploy.' : 'No' }] : [],
      ...(scenario === 'planned-send' || scenario === 'declined' ? {
        workflow: {
          rootId: 'root', organizedRequest: 'Deploy the token', constraints: [],
          activeSubtask: { id: 's1', task: 'Deploy the token', dependsOn: [] }, completed: [], remaining: [],
          referenceOrigins: [], prepareOnly: false
        }
      } : {}),
      host: contractHost, options: options()
    });
    assert.equal(reviewCalls, scenario === 'mixed' ? 1 : 0, scenario);
    assert.equal(simulation.reviewSource, scenario === 'mixed' ? 'intent_reviewer' : 'contract_pipeline', scenario);
    assert.equal(workflow.executions, ['confirmed', 'planned-send'].includes(scenario) ? 1 : 0, scenario);
    assert.equal(workflow.reviews.at(-1)?.mode, ['confirmed', 'planned-send'].includes(scenario) ? 'send' : 'dry_run', scenario);
    assert.equal(workflow.reviews.at(-1)?.decision, scenario === 'declined' ? 'cannot_proceed' : 'approve', scenario);
  }
});

test('a policy-blocked swap explains the missing permission to the builder without publishing', async () => {
  class BlockedWorkflow extends Workflow {
    override simulated(): OrchestratorRunRecord {
      return {
        id: 'sim', intent: { chainId: 1 },
        result: { status: 'pre_policy_denied', reasonCode: 'unsupported_operation', stepIndex: 1 },
        final: { droppedSteps: [{ stepIndex: 1, reasonCode: 'unsupported_operation' }] },
      } as unknown as OrchestratorRunRecord;
    }
  }
  const workflow = new BlockedWorkflow();
  const raw = server();
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, allowedTools: ALL_TOOLS, references: gate,
    workflowFor: () => workflow,
    server: {
      ...raw, async callTool(name, args, meta, options) {
        if (name === 'swap_tokens') return content({ steps: [{ kind: 'contract_call', to: target, value: '0', data: '0x1234' }] });
        return raw.callTool(name, args, meta, options);
      }
    },
    reviewInvoke: async () => ({ finalOutput: JSON.stringify(approve) }),
    invoke: async (builder) => {
      await call(builder.mcpServers[0]!, 'swap_tokens', { tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '<Placeholder_Number1>' });
      const receipt = object(await call(builder.mcpServers[0]!, 'simulate_transaction'));
      assert.match(String(receipt.policyExplanation), /contract calls disabled.*before simulation/);
      assert.match(String(receipt.policyExplanation), /Permissions/);
      assert.equal(object((receipt.outcomes as unknown[])[0]).kind, 'contract_call');
      return final('failure', String(receipt.policyExplanation));
    },
  });
  const result = await agent.execute({ request: 'Swap <Placeholder_Number1> ETH to USDC', history: [], clarifications: [], host, options: options() });
  assert.equal(result.status, 'failed');
  assert.match(result.text, /Nothing was sent/);
  assert.equal(workflow.executions, 0);
});

test('swap builds stay private, carry approval dependencies, and use the same send/dry-run reviewer handoff', async () => {
  for (const mode of ['send', 'dry_run'] as const) {
    const workflow = new Workflow();
    const raw = server();
    let simulations = 0;
    let reviewCalls = 0;
    const swapped: ChatHost = { ...host, executionMode: 'autopay', autopaySessionRef: 'ab'.repeat(32) };
    const events: unknown[] = [];
    const agent = createWalletAgent({
      model: 'test', maxTurns: 6, allowedTools: ALL_TOOLS, references: gate,
      server: {
        ...raw, async callTool(name, args, meta, options) {
          if (name === 'swap_tokens') return content({
            steps: [
              { kind: 'contract_call', to: target, value: '0', data: '0x095ea7b3', call: { function_name: 'approve', input_types: ['address', 'uint256'], parameter_tags: ['spender_address', 'approval_amount'] } },
              { kind: 'contract_call', to: target, value: '0', data: '0x1234', dependsOn: [1] },
            ], quote: { tokenIn: 'USDC', tokenOut: 'LINK', slippageBps: 50, minimumAmountOut: '999999' }
          });
          if (name === 'simulate_transaction') {
            simulations++;
            assert.deepEqual((args?.steps as Array<{ dependsOn?: number[] }>)[2]?.dependsOn, [2]);
          }
          return raw.callTool(name, args, meta, options);
        }
      },
      workflowFor: () => workflow,
      reviewInvoke: async (_agent, input) => {
        reviewCalls++;
        const packet = JSON.stringify(input);
        assert.ok(packet.includes('approval') && packet.includes('USDC') && packet.includes('LINK'));
        assert.ok(packet.includes('<Placeholder_Number1>'), 'the original amount reference reaches the reviewer');
        assert.ok(packet.includes('999999'), 'the reviewer can check minimum-output conditions');
        assert.ok(!packet.includes('0x1234'), 'raw transaction data stays private');
        return { finalOutput: JSON.stringify({ ...approve, mode }) };
      },
      invoke: async (builder) => {
        await call(builder.mcpServers[0]!, 'build_txn', { to: '<Placeholder_Public_address1>', value: '5' }, swapped);
        const queued = object(await call(builder.mcpServers[0]!, 'swap_tokens', { tokenIn: 'USDC', tokenOut: 'LINK', amountIn: '<Placeholder_Number1>', slippageBps: 50 }, swapped));
        assert.deepEqual(queued, { status: 'queued', queuedCount: 3, addedCount: 2, slippageBps: 50 });
        await call(builder.mcpServers[0]!, 'simulate_transaction', {}, swapped);
        return final(mode === 'send' ? 'proposal' : 'simulation', 'Prepared');
      },
    });
    const result = await agent.execute({
      request: `${mode === 'send' ? 'Swap' : 'Simulate swapping'} <Placeholder_Number1> USDC to LINK`,
      history: [], clarifications: [], host: swapped, options: { signal: new AbortController().signal, onEvent: (event) => events.push(event) }
    });
    assert.equal(result.status, 'completed');
    assert.equal(simulations, 1);
    assert.equal(reviewCalls, 1);
    assert.equal(workflow.snapshots[0]?.items[1]?.input.amountIn, '<Placeholder_Number1>');
    assert.equal(workflow.executions, mode === 'send' ? 1 : 0);
    assert.ok(events.some((event) => object(event).type === (mode === 'send' ? 'ticket_ready' : 'simulation_ready')));
  }
});

test('review comparisons preserve wei precision, support units, and reject unsupported expressions', () => {
  assert.equal(exactComparison('9007199254740993 > 9007199254740992'), true);
  assert.equal(exactComparison('100000000000000001 / 10^18 > 0.1'), true);
  assert.equal(exactComparison('(0.1 + 0.2) == 0.3'), true);
  assert.equal(exactComparison('21000 / 10^18 <= 0.000000000000021'), true);
  assert.equal(exactComparison('5 < 4'), false);
  for (const bad of ['process.exit()', '1/0 < 2', '1 < 2 < 3', '(10^36)^(36)^(36) < 1', '5']) assert.throws(() => exactComparison(bad));
});

test('reviewer gets fresh minimal context and only a comparison tool; hidden values stay inside the host', async () => {
  const reviewer = createIntentReviewer({
    model: 'test', references: {
      ...gate, async resolveArgs(args) { return { ok: true, args: { expression: String(args?.expression).replace('<Placeholder_Number1>', '0.1') } }; },
    }, invoke: async (agent, input) => {
      assert.equal(agent.name, 'Intent reviewer');
      assert.equal(input.length, 1);
      const tools = await agent.mcpServers[0]!.listTools();
      assert.deepEqual(tools.map((t) => t.name), ['reference_calculator']);
      const compared = await agent.mcpServers[0]!.callTool('reference_calculator', { expression: '100000000000000001 / 10^18 > <Placeholder_Number1>' });
      assert.deepEqual(contentValue(compared), { satisfied: true });
      return { finalOutput: JSON.stringify(approve) };
    }
  });
  assert.deepEqual(await reviewer({ request: 'Send <Placeholder_Number1> ETH' }, host, new AbortController().signal), {
    ...approve, comparisons: [{ expression: '100000000000000001 / 10^18 > <Placeholder_Number1>', satisfied: true }],
  });
});

test('review comparisons expand calculator provenance instead of relying on rounded intermediate results', async () => {
  const reviewer = createIntentReviewer({
    model: 'test', references: {
      ...gate, async resolveArgs(args) {
        const expression = String(args?.expression);
        assert.ok(!expression.includes('<Placeholder_Number9>'));
        return { ok: true, args: { expression: expression.replaceAll('<Placeholder_Number1>', '9007199254740992') } };
      }
    }, invoke: async (agent) => {
      const result = await agent.mcpServers[0]!.callTool('reference_calculator', { expression: '<Placeholder_Number9> > <Placeholder_Number1>' });
      assert.deepEqual(contentValue(result), { satisfied: true });
      return { finalOutput: JSON.stringify(approve) };
    }
  });
  await reviewer({
    referenceOrigins: [{
      ref: '<Placeholder_Number9>', tool: 'reference_calculator',
      input: { expression: '<Placeholder_Number1> + 1' }, inputRefs: ['<Placeholder_Number1>']
    }]
  }, host, new AbortController().signal);
});

test('reviewed send excludes direct proposal, rebuilds an empty batch, and publishes one ticket without another simulation', async () => {
  const workflow = new Workflow();
  const events: string[] = [];
  let reviewCalls = 0;
  const reviewer: Invoke = async (_agent, input) => {
    reviewCalls++;
    const packet = JSON.stringify(input);
    // Chat history reaches the reviewer only as labelled context, never as the request.
    // The reviewer sees earlier messages only inside builderContext (context, never authorization).
    assert.match(packet, /builderContext[\s\S]*OLD CHAT HISTORY/);
    assert.ok(!packet.includes(target));
    assert.match(packet, /clarificationAnswers/);
    assert.match(packet, /referenceOrigins/);
    return {
      finalOutput: JSON.stringify(reviewCalls === 1
        ? { decision: 'rebuild_required', mode: 'send', findings: ['Use <Placeholder_Number1>, not <Placeholder_Number2>.'] } : approve)
    };
  };
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: (input) => { assert.equal(input.taskId, 'logical-task'); return workflow; }, reviewInvoke: reviewer,
    invoke: async (agent) => {
      const tools = agent.mcpServers[0]!;
      const names = (await tools.listTools()).map((t) => t.name);
      assert.ok(!names.includes('propose_transaction'));
      assert.ok(!names.includes('execute_txn'));
      assert.equal(object(object(await call(tools, 'execute_txn')).error).code, 'TOOL_NOT_ALLOWED');
      await call(tools, 'extract', { url: 'https://example.invalid' });
      await call(tools, 'resolve', { name: '<PlaceholderContactName1>' });
      await call(tools, 'reference_calculator', { expression: '<Placeholder_Number1> / 2' });
      await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number2>' });
      assert.equal(object(object(await call(tools, 'simulate_transaction')).review).decision, 'rebuild_required');
      assert.equal(object(object(await call(tools, 'execute_txn')).error).code, 'TOOL_NOT_ALLOWED');
      assert.deepEqual(await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' }), { status: 'queued', queuedCount: 1 });
      await call(tools, 'simulate_transaction');
      assert.equal(object(object(await call(tools, 'execute_txn', { simulationId: 'some-other-simulation' })).error).code, 'TOOL_NOT_ALLOWED');
      assert.equal(object(await call(tools, 'execute_txn')).error && object(object(await call(tools, 'execute_txn')).error).code, 'TOOL_NOT_ALLOWED');
      await call(tools, 'execute_txn');
      return final('proposal', 'Ready');
    },
  });
  const result = await agent.execute({
    taskId: 'logical-task', request: 'Send <Placeholder_Number1> ETH to <PlaceholderContactName1>',
    history: [{ role: 'assistant', content: 'OLD CHAT HISTORY', createdAt: 0 }],
    clarifications: [{ kind: 'planner_question', stepId: null, question: 'Which chain?', answer: 'Ethereum' }], host,
    options: { ...options(), onEvent(event) { if (event.type === 'ticket_ready') events.push(event.ticketId); } }
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Ready');
  assert.equal(workflow.executions, 1);
  assert.equal(workflow.snapshots.length, 2);
  assert.equal(workflow.snapshots[1]?.items.length, 1);
  assert.equal(workflow.snapshots[1]?.items[0]?.input.value, '<Placeholder_Number1>');
  assert.ok(workflow.snapshots[0]?.origins.some((o) => o.tool === 'resolve'));
  assert.deepEqual(workflow.snapshots[0]?.origins.find((o) => o.tool === 'resolve')?.inputRefs, ['<PlaceholderContactName1>']);
  assert.ok(!workflow.originRows.some((o) => o.ref === '<Placeholder_Number999>'));
  assert.deepEqual(events, ['published-once']);
});

test('review failures do not become builder clarification questions', async () => {
  const workflow = new Workflow();
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow,
    reviewInvoke: async () => ({ finalOutput: JSON.stringify({ decision: 'cannot_proceed', mode: 'dry_run', findings: ['Amount per person or total?'] }) }),
    invoke: async (agent) => {
      await call(agent.mcpServers[0]!, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' });
      await call(agent.mcpServers[0]!, 'simulate_transaction');
      return final('question', 'Is that amount for each recipient or shared between them?');
    },
  });
  assert.equal((await agent.execute({ request: 'Send ETH', history: [], clarifications: [], host, options: options() })).status, 'failed');
  assert.equal(workflow.executions, 0);
});

test('a correctly built dry run cannot hand off and an unmet gas condition does not rebuild', async () => {
  for (const review of [{ ...approve, mode: 'dry_run' }, { decision: 'cannot_proceed', mode: 'send', findings: ['Gas exceeds your ceiling.'] }] as IntentReview[]) {
    const workflow = new Workflow();
    const agent = createWalletAgent({
      model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
      workflowFor: () => workflow, reviewInvoke: async () => ({ finalOutput: JSON.stringify(review) }),
      invoke: async (agent) => {
        const tools = agent.mcpServers[0]!;
        await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' });
        await call(tools, 'simulate_transaction');
        assert.equal(object(object(await call(tools, 'execute_txn')).error).code, 'TOOL_NOT_ALLOWED');
        return final('failure', 'Nothing sent');
      },
    });
    await agent.execute({ request: 'Request', history: [], clarifications: [], host, options: options() });
    assert.equal(workflow.executions, 0);
    assert.equal(workflow.snapshots.length, 1);
  }
});

test('at most three construction rebuilds are allowed, and malformed review output never publishes', async () => {
  const workflow = new Workflow();
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow,
    reviewInvoke: async () => ({ finalOutput: JSON.stringify({ decision: 'rebuild_required', mode: 'send', findings: ['Wrong reference'] }) }),
    invoke: async (agent) => {
      const tools = agent.mcpServers[0]!;
      for (let i = 0; i < 4; i++) { await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number2>' }); await call(tools, 'simulate_transaction'); }
      assert.equal(object(object(await call(tools, 'build_txn')).error).code, 'QUEUE_FROZEN');
      return final('failure', 'Stopped');
    },
  });
  const result = await agent.execute({ request: 'Send', history: [], clarifications: [], host, options: options() });
  assert.equal(workflow.snapshots.length, 4);
  assert.equal(workflow.executions, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.text, 'Stopped');
  const malformed = createIntentReviewer({ model: 'test', references: gate, invoke: async () => ({ finalOutput: 'Looks fine!' }) });
  await assert.rejects(malformed({}, host, new AbortController().signal));
});

test('the actual SDK loop completes build -> fresh reviewer -> automatic host handoff', async () => {
  const workflow = new Workflow();
  let builderCalls = 0;
  let reviewerCalls = 0;
  const builder: Model = {
    async getResponse(): Promise<ModelResponse> {
      const n = ++builderCalls;
      return {
        usage: new Usage(), output: n <= 2 ? [{
          type: 'function_call', name: ['build_txn', 'simulate_transaction'][n - 1]!,
          arguments: JSON.stringify(n === 1 ? { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' } : {}), callId: `build-${n}`, status: 'completed'
        }]
          : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({ kind: 'proposal', text: 'Ready', evidence: ['simulate_transaction'] }) }] }]
      };
    },
    async *getStreamedResponse() { throw new Error('No streaming'); },
  };
  const reviewer: Model = {
    async getResponse(request): Promise<ModelResponse> {
      reviewerCalls++;
      assert.equal((request.input as unknown[]).length, 1);
      assert.match(JSON.stringify(request.input), /builderContext/);
      return { usage: new Usage(), output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(approve) }] }] };
    },
    async *getStreamedResponse() { throw new Error('No streaming'); },
  };
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow, invoke: async (a, i, o) => { a.model = builder; return run(a, i, o); },
    reviewInvoke: async (a, i, o) => { a.model = reviewer; return run(a, i, o); },
  });
  const result = await agent.execute({
    request: 'Send <Placeholder_Number1> ETH to <Placeholder_Public_address1>', history: [
      { role: 'assistant', content: 'OLD CHAT HISTORY', createdAt: 0 },
    ], clarifications: [], host, options: options()
  });
  assert.equal(result.status, 'completed');
  assert.equal(builderCalls, 3);
  assert.equal(reviewerCalls, 1);
  assert.equal(workflow.executions, 1);
  assert.equal(result.text, 'Ready');
});

test('advisory gas findings publish a matching send without a rebuild or clarification', async () => {
  const workflow = new Workflow();
  const warning = 'Item 1 exceeds the gas ceiling; you may reject it in your wallet.';
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow,
    reviewInvoke: async () => ({ finalOutput: JSON.stringify({ ...approve, warnings: [warning] }) }),
    invoke: async (agent) => {
      const tools = agent.mcpServers[0]!;
      await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' });
      const receipt = object(await call(tools, 'simulate_transaction'));
      assert.equal(receipt.ticketId, 'published-once');
      assert.deepEqual(object(receipt.review).warnings, [warning]);
      return final('proposal', 'The transfer is ready. Its estimated fee exceeds the gas ceiling you requested; you can reject it in your wallet.');
    },
  });
  const result = await agent.execute({ request: 'Send ETH with gas below my ceiling', history: [], clarifications: [], host, options: options() });
  assert.equal(result.status, 'completed');
  assert.equal(workflow.executions, 1);
  assert.equal(workflow.snapshots.length, 1);
  assert.match(result.text, /exceeds the gas ceiling/);
});

test('prepare-only emits a reviewed simulation receipt and never publishes a ticket', async () => {
  const workflow = new Workflow();
  const events: string[] = [];
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references: gate, server: server(), allowedTools: ALL_TOOLS,
    workflowFor: () => workflow, reviewInvoke: async () => ({ finalOutput: JSON.stringify({ ...approve, mode: 'dry_run' }) }),
    invoke: async (agent) => {
      await call(agent.mcpServers[0]!, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' });
      await call(agent.mcpServers[0]!, 'simulate_transaction');
      return final('simulation', 'Prepared');
    },
  });
  const result = await agent.execute({
    request: 'Prepare ETH transfer', history: [], clarifications: [], host,
    options: { ...options(), onEvent(event) { events.push(event.type); } }
  });
  assert.equal(result.status, 'completed');
  assert.equal(workflow.executions, 0);
  assert.ok(events.includes('simulation_ready'));
  assert.ok(!events.includes('ticket_ready'));
});

test('gas comparisons support exact scientific notation and common exponent syntax without floats', () => {
  assert.equal(exactComparison('3.75356e13 / 1e18 <= 5e-5'), true);
  assert.equal(exactComparison('3.75356E13 / 10**18 > 1e-6'), true);
  assert.equal(exactComparison('9007199254740993e0 > 9007199254740992'), true);
  assert.equal(exactComparison('9,007,199,254,740,993.000001 * 1e6 == 9007199254740993000001'), true);
  assert.throws(() => exactComparison('9,00.1 < 2'));
  assert.throws(() => exactComparison('1e1000000 < 2'));
});

test('failed comparisons preserve reference-only reason evidence instead of silently losing the cause', async () => {
  const reviewer = createIntentReviewer({
    model: 'test', references: gate, invoke: async (agent) => {
      const failed = contentValue(await agent.mcpServers[0]!.callTool('reference_calculator', { expression: 'undefined / 10^18 < 1' }));
      assert.equal(object(object(failed).error).reasonCode, 'UNSUPPORTED_COMPARISON_EXPRESSION');
      // Only gas conditions are advisory: an unverifiable balance/price/amount condition must stop the review.
      const message = String(object(object(failed).error).message);
      assert.match(message, /gas condition[^.]*advisory warning/);
      assert.match(message, /any other condition[^.]*cannot_proceed/);
      return { finalOutput: JSON.stringify({ ...approve, warnings: ['Gas could not be checked.'] }) };
    }
  });
  const result = await reviewer({}, host, new AbortController().signal);
  assert.deepEqual(result.comparisonErrors, [{ expression: 'undefined / 10^18 < 1', code: 'UNSUPPORTED_COMPARISON_EXPRESSION' }]);
});

test('trusted autopay account selection binds the review workflow and the simulated account together', async () => {
  const autopayAddress = '0x3333333333333333333333333333333333333333';
  const autopayHost: ChatHost = { ...host, executionMode: 'autopay', autopaySessionRef: 'ab'.repeat(32) };
  const workflow = new Workflow();
  const bound: ChatHost[] = [];
  const raw = server();
  let simulatedAccount: unknown;
  let reviews = 0;
  const bases: unknown[] = [];
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, allowedTools: ALL_TOOLS,
    references: {
      ...gate, async resolveArgs(args, scope) {
        assert.equal(scope.executionMode, 'autopay');
        assert.equal(scope.autopaySessionRef, autopayHost.autopaySessionRef);
        if (Array.isArray(args?.steps)) bases.push(args.account);
        return { ok: true, args: Array.isArray(args?.steps) ? { ...args, account: { type: 'eoa', address: autopayAddress } } : args };
      }
    },
    server: {
      ...raw, async callTool(name, args, meta, options) {
        if (name === 'simulate_transaction') simulatedAccount = args?.account;
        return raw.callTool(name, args, meta, options);
      }
    },
    workflowFor: (input) => { bound.push(input.host); return workflow; },
    reviewInvoke: async () => ({
      finalOutput: JSON.stringify(reviews++ === 0
        ? { ...approve, decision: 'rebuild_required', findings: ['Correct the construction'] } : approve)
    }),
    invoke: async (builder) => {
      const tools = builder.mcpServers[0]!;
      for (let i = 0; i < 2; i++) {
        const built = await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '5', account: host.walletAddress }, autopayHost);
        assert.equal(object(built).status, 'queued');
        await call(tools, 'simulate_transaction', {}, autopayHost);
      }
      return final('proposal', 'Ready');
    },
  });
  const events: unknown[] = [];
  const result = await agent.execute({
    request: 'Send 5 ETH', history: [], clarifications: [], host: autopayHost,
    options: { signal: new AbortController().signal, onEvent: (event) => events.push(event) }
  });
  assert.equal(result.status, 'completed');
  assert.equal(workflow.executions, 1);
  assert.equal(bound.at(-1)?.walletAddress, autopayAddress);
  assert.deepEqual(simulatedAccount, { type: 'eoa', address: autopayAddress });
  assert.deepEqual(bases, [{ type: 'eoa', address: host.walletAddress }, { type: 'eoa', address: host.walletAddress }]);
  assert.ok(events.some((event) => object(event).type === 'ticket_ready' && object(event).executionMode === 'autopay'));
});

test('a combined workflow preview passes scoped context to review and cannot publish even if reviewer returns send', async () => {
  const workflow = new Workflow();
  let packet: Record<string, unknown> | undefined;
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, server: server(), references: gate, allowedTools: ALL_TOOLS,
    workflowFor: () => workflow,
    reviewInvoke: async (_agent, items) => { const body = object(items[0]).content; packet = JSON.parse(typeof body === 'string' ? body : (body as unknown[]).map((part) => object(part).text ?? '').join('')); return { finalOutput: JSON.stringify(approve) }; },
    invoke: async (agent) => {
      await call(agent.mcpServers[0]!, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number1>' });
      await call(agent.mcpServers[0]!, 'simulate_transaction'); return final('simulation', 'Preview');
    },
  });
  const context = { rootId: 'root', organizedRequest: 'Prepare payment', constraints: [], activeSubtask: { id: 'preview', task: 'Prepare payment', dependsOn: [] }, completed: [], remaining: [], referenceOrigins: [], prepareOnly: true };
  const result = await agent.execute({ request: 'Prepare payment', history: [], clarifications: [], workflow: context, host, options: options() });
  assert.equal(workflow.executions, 0); assert.equal(result.status, 'completed');
  assert.deepEqual(packet?.workflow, context);
});

test('exact conversion preserves source references, reaches reviewer, and queues exact token calldata', async () => {
  const { buildSmartTxn } = await import('../../../core/src/mcp/mcp_tools/build_smart_txn.js');
  const workflow = new Workflow();
  const contract = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
  const base = server();
  let converted = false, sawReview = false;
  const adapter = {
    ...base, async callTool(name: string, args: Record<string, unknown> | null) {
      if (name === 'to_base_units') {
        converted = true; assert.equal(args?.amount, '<Placeholder_Number1>');
        return content({ reference: '<Placeholder_Number9>', inputUnit: 'token', outputUnit: 'base_units', asset: { kind: 'erc20', symbol: 'USDC', address: contract, chainId: 1, decimals: 6, decimalsSource: 'local_registry' } });
      }
      if (name === 'build_smart_txn') {
        assert.equal((args?.parameters as string[])[1], '9007199254740993000001');
        return content(await buildSmartTxn(args as Parameters<typeof buildSmartTxn>[0]));
      }
      return base.callTool(name, args);
    }
  };
  const references: ReferenceGate = {
    async resolveArgs(args) {
      return { ok: true, args: JSON.parse(JSON.stringify(args).replaceAll('<Placeholder_Public_address1>', target).replaceAll('<Placeholder_Number9>', '9007199254740993000001')) };
    }, maskOutput: gate.maskOutput
  };
  const agent = createWalletAgent({
    model: 'test', maxTurns: 6, references, server: adapter, allowedTools: ALL_TOOLS, workflowFor: () => workflow,
    reviewInvoke: async (_reviewer, input) => {
      const serialized = JSON.stringify(input); assert.match(serialized, /to_base_units/); assert.match(serialized, /base_units/); assert.ok(!serialized.includes('9007199254740993000001')); sawReview = true;
      return { finalOutput: JSON.stringify({ ...approve, mode: 'dry_run' }) };
    },
    invoke: async (builder) => {
      const tools = builder.mcpServers[0]!;
      await call(tools, 'to_base_units', { amount: '<Placeholder_Number1>', asset: 'USDC' });
      const badNative = object(await call(tools, 'build_txn', { to: '<Placeholder_Public_address1>', value: '<Placeholder_Number9>' }));
      assert.equal(object(badNative.error).code, 'INVALID_INPUT');
      await call(tools, 'build_smart_txn', { to: contract, value: '0', function_name: 'transfer', input_types: ['address', 'uint256'], output_types: ['bool'], parameters: ['<Placeholder_Public_address1>', '<Placeholder_Number9>'], parameter_tags: ['recipient_address', 'amount_transferred'] });
      await call(tools, 'simulate_transaction'); return final('simulation', 'Prepared');
    },
  });
  const result = await agent.execute({ request: 'Prepare a USDC payment of <Placeholder_Number1>', history: [], clarifications: [], host, options: options() });
  assert.equal(result.status, 'completed'); assert.ok(converted && sawReview);
  assert.equal(workflow.snapshots[0]?.items.length, 1);
  assert.equal(workflow.snapshots[0]?.origins.find(o => o.tool === 'to_base_units')?.input.amount, '<Placeholder_Number1>');
});

test('reviewer numeric checks expand exact unit-conversion provenance with the original decimal source', async () => {
  const reviewer = createIntentReviewer({
    model: 'test', references: { ...gate, async resolveArgs(args) { return { ok: true, args: { expression: String(args?.expression).replaceAll('<Placeholder_Number1>', '0.1') } }; } },
    invoke: async (agent) => {
      assert.deepEqual(contentValue(await agent.mcpServers[0]!.callTool('reference_calculator', { expression: '<Placeholder_Number9> == 100000' })), { satisfied: true });
      return { finalOutput: JSON.stringify(approve) };
    },
  });
  await reviewer({ referenceOrigins: [{ ref: '<Placeholder_Number9>', tool: 'to_base_units', input: { amount: '<Placeholder_Number1>', asset: 'USDC' }, inputRefs: ['<Placeholder_Number1>'], output: { unit: 'base_units', asset: { kind: 'erc20', chainId: 1, symbol: 'USDC', decimals: 6, decimalsSource: 'local_registry' } } }] }, host, new AbortController().signal);
});
