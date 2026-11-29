import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { encodeAbiParameters, encodeFunctionData, parseAbi } from 'viem';
import { parseExecutionIntent, type ExecutionIntent } from '../../../src/domain/execution-intent.js';
import { loadConfig } from '../../../src/config/env.js';
import { closeDatabase, execute, initDatabase, transaction } from '../../../src/db/index.js';
import { createLogger } from '../../../src/logger/logger.js';
import { callHostScope } from '../../../src/mcp/host_context.js';
import { configureProposeTransactionRuntime, resetProposeTransactionRuntimeForTests } from '../../../src/mcp/mcp_tools/propose_transaction.js';
import { configureSwapTokensRuntime, continueSwap, resetSwapTokensRuntimeForTests, swapTokens } from '../../../src/mcp/mcp_tools/swap_tokens.js';
import type { UnresolvedExecutionIntent, OrchestratorRun } from '../../../src/orchestrator/index.js';
import { getExecutionTicket } from '../../../src/repositories/execution-tickets/index.js';
import { claimSwapContinuation, finishSwapContinuation, saveSwapContinuation, listPendingSwapContinuations } from '../../../src/repositories/swap-continuations.repository.js';
import { StaticKeyProvider } from '../../helpers.js';

const account = '0x1111111111111111111111111111111111111111';
const token = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const router = '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E';
const caller = { userId: 'alice', chatSessionId: 'chat-swap', walletAddress: account, walletChainId: 11155111 };
const input = { tokenIn: 'USDC', tokenOut: 'LINK', amountIn: '1', slippageBps: 50 };
const approveAbi = parseAbi(['function approve(address,uint256) returns (bool)']);
const directory = mkdtempSync(join(tmpdir(), 'swap-continuation-'));
const originalFetch = globalThis.fetch;
let allowance = 0n;
let quote = 100n;
let head = 101n;
let quoteCalls = 0;
const prepared: ExecutionIntent[] = [];

function seed(ticketId: string, status: string, intent?: UnresolvedExecutionIntent) {
  const steps = intent ? parseExecutionIntent(intent).steps : [{
    to: token, value: '0', data: encodeFunctionData({ abi: approveAbi, functionName: 'approve', args: [router, 1_000_000n] }),
  }];
  execute(
    "INSERT INTO simulation_results (id,user_id,session_id,request_id,status,intent_hash,raw_json,final_json,created_at) VALUES (?, ?, ?, ?, 'succeeded', '0xhash', '{}', ?, ?)",
    [ticketId, caller.userId, caller.chatSessionId, 'req-' + ticketId, JSON.stringify({
      handoff: { chainId: 11155111, account: { type: 'eoa', address: account }, simulatedBlock: '99',
        transactionRequests: steps.map((step, i) => ({ ...step, stepIndex: i + 1, chainId: 11155111, from: account })) },
    }), Date.now()],
  );
  execute(
    "INSERT INTO trxn_status (id,chain_id,to_address,value,data,status,tx_hash,block_number,nonce,created_at,updated_at) VALUES (?,11155111,?,'0','0x', ?, ?, '100',0,?,?)",
    [ticketId, token, status === 'succeeded' ? 'confirmed' : 'prepared', status === 'succeeded' ? '0x' + ticketId.replaceAll('-', '').padEnd(64, '0') : null, Date.now(), Date.now()],
  );
  execute(
    'INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,created_at,updated_at,expires_at) VALUES (?,?,1,?,?,?,1,?,?,?,?)',
    [ticketId, ticketId, caller.userId, caller.chatSessionId, status, status === 'succeeded' ? 1 : 0, Date.now(), Date.now(), Date.now() + 60_000],
  );
}

before(() => {
  const config = loadConfig({ APP_DB_PATH: join(directory, 'app.db'), LOG_LEVEL: 'fatal' });
  initDatabase({ config, logger: createLogger(config.log), keyProvider: new StaticKeyProvider() });
});
after(() => {
  globalThis.fetch = originalFetch;
  resetProposeTransactionRuntimeForTests();
  resetSwapTokensRuntimeForTests();
  closeDatabase();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  for (const table of ['execution_trxn_reference', 'trxn_status', 'simulation_results']) execute('DELETE FROM ' + table);
  allowance = 0n; quote = 100n; head = 101n; quoteCalls = 0; prepared.length = 0;
  configureSwapTokensRuntime({ getAccount: () => ({ type: 'eoa', address: account }), getChainId: () => 11155111, getRpcUrl: () => 'http://synthetic.invalid' });
  configureProposeTransactionRuntime({
    getContext: () => ({ userId: caller.userId, walletId: account, sessionId: caller.chatSessionId, source: 'USER' }),
    getAccount: () => ({ type: 'eoa', address: account }), getChainId: () => 11155111,
    orchestrator: {
      async prepare(intent) {
        prepared.push(parseExecutionIntent(intent));
        const ticketId = randomUUID();
        return {
          result: { status: 'awaiting_signature', stage: 'handoff', requestId: String(intent.requestId), ticketId, stepCount: 1, droppedSteps: [],
            simulation: { allSucceeded: true, failedStep: null, balanceChangesExplained: false, notices: [], steps: [] } },
          hostOnly: { runId: ticketId, requestId: String(intent.requestId), steps: [] },
        } as OrchestratorRun;
      },
    },
    record: ({ run, raw, onRecorded }) => transaction(() => {
      assert.equal(run.result.status, 'awaiting_signature');
      if (run.result.status !== 'awaiting_signature') return;
      seed(run.result.ticketId, 'awaiting_approval', raw);
      onRecorded?.(run.result);
    }),
  });
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string; params?: [{ data?: string }] };
    let result: string;
    if (request.method === 'eth_chainId') result = '0xaa36a7';
    else if (request.method === 'eth_blockNumber') result = '0x' + head.toString(16);
    else {
      const selector = request.params?.[0]?.data?.slice(0, 10);
      if (selector === '0x70a08231') result = encodeAbiParameters([{ type: 'uint256' }], [10_000_000n]);
      else if (selector === '0xdd62ed3e') result = encodeAbiParameters([{ type: 'uint256' }], [allowance]);
      else if (selector === '0x1698ee82') result = encodeAbiParameters([{ type: 'address' }], [router]);
      else {
        quoteCalls++;
        result = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [quote, 0n, 0, 50_000n]);
      }
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  };
});

const resume = (ticketId: string) => callHostScope(caller, () => continueSwap({ approvalTicketId: ticketId }));

test('approval saves the request, continuation refreshes its quote and repeated calls reuse one child ticket', async () => {
  const approval = await swapTokens(input);
  assert.equal(approval.status, 'approval_required');
  const id = approval.approval!.ticketId!;
  assert.equal(getExecutionTicket(id)?.swapContinuation?.state, 'pending');
  await assert.rejects(resume(id), /approval must be confirmed/);
  execute("UPDATE execution_trxn_reference SET execution_status = 'succeeded', executed_steps = 1 WHERE execution_id = ?", [id]);
  execute("UPDATE trxn_status SET status = 'confirmed', tx_hash = ? WHERE id = ?", ['0x' + '1'.repeat(64), id]);
  allowance = 1_000_000n;
  quote = 200n;
  const [first, concurrent] = await Promise.all([resume(id), resume(id)]);
  assert.equal(first.status, 'ready');
  assert.equal(concurrent.status, 'preparing');
  assert.equal(prepared.length, 2); // Approval and one swap, never a duplicate.
  assert.equal(quoteCalls, 6); // Three fee tiers before and three after approval.
  const swap = prepared[1]!.steps[0]!;
  assert.equal(swap.kind, 'contract_call');
  assert.equal(swap.kind === 'contract_call' ? swap.call?.function_name : undefined, 'exactInputSingle');
  const decoded = (await import('viem')).decodeFunctionData({
    abi: parseAbi(['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)']),
    data: swap.data as `0x${string}`,
  });
  assert.equal((decoded.args![0] as readonly unknown[])[5], 199n);
  assert.deepEqual(await resume(id), first);
  assert.equal(prepared.length, 2);
  assert.equal(getExecutionTicket(id)?.swapContinuation?.swapStatus, 'awaiting_approval');
  execute("UPDATE execution_trxn_reference SET execution_status = 'failed', reason_code = 'tx_reverted' WHERE execution_id = ?", [first.ticketId!]);
  const progress = getExecutionTicket(id)?.swapContinuation;
  assert.equal(progress?.swapStatus, 'failed');
  assert.equal(progress?.swapReason, 'tx_reverted');
});

test('continuation refuses other users and chains, and never creates a second approval when allowance is gone', async () => {
  const id = randomUUID();
  seed(id, 'succeeded');
  saveSwapContinuation(id, input);
  for (const host of [{ ...caller, userId: 'bob' }, { ...caller, walletChainId: 1 }, { ...caller, walletAddress: token }]) {
    await assert.rejects(callHostScope(host, () => continueSwap({ approvalTicketId: id })), /not found/);
  }
  await assert.rejects(resume(id), /approval no longer covers/);
  assert.equal(prepared.length, 0);
  assert.equal(getExecutionTicket(id)?.swapContinuation?.state, 'failed');
  assert.match(getExecutionTicket(id)?.swapContinuation?.message ?? '', /approval no longer covers/);
  allowance = 1_000_000n;
  assert.equal((await resume(id)).status, 'failed');
  assert.equal(prepared.length, 0); // Repeated calls preserve the failure instead of preparing again.
});

test('a quote from before the approval block is rejected', async () => {
  const id = randomUUID();
  seed(id, 'succeeded');
  saveSwapContinuation(id, input);
  head = 99n;
  await assert.rejects(resume(id), /confirmation block/);
  assert.equal(prepared.length, 0);
});

test('expired claims can recover and stale writers cannot link a child ticket', () => {
  const id = randomUUID();
  seed(id, 'succeeded');
  saveSwapContinuation(id, input);
  const first = claimSwapContinuation(id, 0)!;
  const second = claimSwapContinuation(id, 300_001)!;
  assert.ok(first.claimId && second.claimId);
  assert.throws(() => finishSwapContinuation(id, first.claimId!, { status: 'ready', ticketId: 'stale' }), /claim expired/);
  finishSwapContinuation(id, second.claimId!, { status: 'ready', ticketId: 'current' });
  assert.equal(claimSwapContinuation(id)?.result?.ticketId, 'current');
});

test('restart recovery finds confirmed pending approvals and expired claims, skipping active and completed work', () => {
  const confirmed = randomUUID();
  const unconfirmed = randomUUID();
  seed(confirmed, 'succeeded');
  seed(unconfirmed, 'awaiting_approval');
  saveSwapContinuation(confirmed, input);
  saveSwapContinuation(unconfirmed, input);
  assert.deepEqual(listPendingSwapContinuations(0), [confirmed]);
  const claim = claimSwapContinuation(confirmed, 0)!;
  assert.deepEqual(listPendingSwapContinuations(1), []);
  assert.deepEqual(listPendingSwapContinuations(300_001), [confirmed]);
  finishSwapContinuation(confirmed, claim.claimId!, { status: 'ready', ticketId: 'existing-swap' });
  assert.deepEqual(listPendingSwapContinuations(300_001), []);
});
