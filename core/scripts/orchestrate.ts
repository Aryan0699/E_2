/**
 * Development run of the whole access layer for one intent:
 *
 *   resolve → per step [access ∥ pre-policy] → simulate on a private fork → post-policy → approval → wallet
 *
 *   npm run orchestrate -- [--yes] [--policy <file>] [--phone-book <file>] <intent.json>
 *
 * Real parts: the orchestrator, the policy engine (with your config files) and the simulator's session forks.
 * Development stand-ins (replace with the real components when they exist):
 *   resolver   passes the intent through (it must already hold real addresses)
 *   access     allows every step
 *   approval   prints what you are approving and asks y/n on the terminal (--yes approves without asking)
 *   wallet     signs with DEV_WALLET_PRIVATE_KEY and sends to a LOCAL chain only (loopback RPC, chain 31337)
 *
 * Needs the simulator settings (SIMULATOR_ENABLED, SIMULATOR_FORK_URL, SIMULATOR_CHAIN_ID) and, to execute,
 * DEV_WALLET_PRIVATE_KEY. The wallet sends to DEV_WALLET_RPC_URL (default: SIMULATOR_FORK_URL).
 *
 * stdout: the LLM-facing result only. stderr: logs, the approval screen and host-only policy messages.
 */
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { createPublicClient, createWalletClient, http, isAddressEqual, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logger/logger.js';
import { createPolicyEngineAdapter } from '../src/orchestrator/adapters/policy-engine.adapter.js';
import {
  createOrchestrator,
  type Approval,
  type ApprovalRequest,
  type UnresolvedExecutionIntent,
  type WalletResult,
} from '../src/orchestrator/index.js';
import { loadPolicyConfiguration } from '../src/policy/index.js';
import {
  ForkSessionPool,
  SimulatorError,
  decodeErc20TransferData,
  parseExecutionIntent,
  startSessionRuntime,
  type ExecutionIntent,
} from '../src/simulator/index.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  strict: true,
  options: {
    yes: { type: 'boolean', default: false },
    policy: { type: 'string', default: 'config/user-configurables.json' },
    'phone-book': { type: 'string', default: 'config/phone-book.json' },
  },
});

const err = (line = '') => process.stderr.write(`${line}\n`);

/** The approval screen. This is the user's own trusted view, so it shows the real values. */
async function askApproval(request: ApprovalRequest): Promise<Approval> {
  const { resolvedIntent: intent, intentHash, reports } = request;
  const last = reports.at(-1);
  err('');
  err('──────── APPROVAL REQUIRED ────────');
  err(`request   ${intent.requestId}   chain ${intent.chainId}   account ${intent.account.address}`);
  intent.steps.forEach((step, offset) => {
    if (step.kind === 'native_transfer') {
      err(`step ${offset + 1}    send ${step.value} wei ETH to ${step.to}`);
    } else {
      const transfer = decodeErc20TransferData(step.data);
      err(`step ${offset + 1}    send ${transfer.amount} units of token ${step.to} to ${transfer.recipient}`);
    }
  });
  if (last) {
    err(`simulated ETH change ${last.accountState.native.change} wei   max gas ${last.gas.maximum} wei`);
    if (last.notices.length > 0) err(`notices   ${last.notices.join(', ')}`);
  }
  err(`intent hash ${intentHash}`);
  err('───────────────────────────────────');

  let approved = values.yes;
  if (!approved) {
    if (!process.stdin.isTTY) return { approved: false, reasonCode: 'no_interactive_approver' };
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    approved = /^y(es)?$/i.test((await prompt.question('Approve and sign? [y/N] ')).trim());
    prompt.close();
  }
  return approved
    ? { approved: true, intentHash, approvalId: `dev-${Date.now()}` }
    : { approved: false, reasonCode: 'user_rejected' };
}

/** Signs and sends each step in order on a local chain, waiting for each receipt. */
function createLocalWallet(rpcUrl: string | undefined) {
  return {
    async execute(intent: ExecutionIntent): Promise<WalletResult> {
      const key = process.env['DEV_WALLET_PRIVATE_KEY'];
      if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
        return { ok: false, failedStep: 1, executedSteps: 0, reasonCode: 'dev_wallet_key_missing' };
      }
      const url = rpcUrl ? new URL(rpcUrl) : undefined;
      if (!url || !['127.0.0.1', 'localhost'].includes(url.hostname) || intent.chainId !== foundry.id) {
        return { ok: false, failedStep: 1, executedSteps: 0, reasonCode: 'dev_wallet_local_chain_only' };
      }
      const account = privateKeyToAccount(key as Hex);
      if (!isAddressEqual(account.address, intent.account.address as Hex)) {
        return { ok: false, failedStep: 1, executedSteps: 0, reasonCode: 'dev_wallet_account_mismatch' };
      }
      const transport = http(url.toString());
      const wallet = createWalletClient({ account, chain: foundry, transport });
      const reader = createPublicClient({ chain: foundry, transport });

      for (const [offset, step] of intent.steps.entries()) {
        try {
          const hash = await wallet.sendTransaction({
            to: step.to as Hex,
            value: BigInt(step.value),
            ...(step.kind === 'erc20_transfer' ? { data: step.data as Hex } : {}),
            ...(step.nonce === undefined ? {} : { nonce: Number(step.nonce) }),
            ...(step.gas === undefined ? {} : { gas: BigInt(step.gas) }),
            ...(step.fees === undefined ? {} : {
              maxFeePerGas: BigInt(step.fees.maxFeePerGas),
              maxPriorityFeePerGas: BigInt(step.fees.maxPriorityFeePerGas),
            }),
          });
          const receipt = await reader.waitForTransactionReceipt({ hash });
          err(`wallet    step ${offset + 1} mined in block ${receipt.blockNumber}: ${receipt.status} (${hash})`);
          if (receipt.status !== 'success') {
            return { ok: false, failedStep: offset + 1, executedSteps: offset, reasonCode: 'step_reverted' };
          }
        } catch {
          return { ok: false, failedStep: offset + 1, executedSteps: offset, reasonCode: 'send_failed' };
        }
      }
      return { ok: true, executedSteps: intent.steps.length };
    },
  };
}

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'orchestrate-cli', fd: 2 });
  const intentPath = positionals[0];
  if (!intentPath) {
    err('usage: npm run orchestrate -- [--yes] [--policy <file>] [--phone-book <file>] <intent.json>');
    return 2;
  }

  const { forkUrl, chainId } = config.simulator;
  if (!config.simulator.enabled || forkUrl === undefined || chainId === undefined) {
    err('Set SIMULATOR_ENABLED=true, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID (see docs/simulator.md).');
    return 2;
  }

  let policy;
  try {
    policy = loadPolicyConfiguration({ userConfigurables: values.policy, phoneBook: values['phone-book'] });
  } catch (error) {
    err(error instanceof Error ? error.message : 'policy configuration could not be loaded');
    err('Copy config/*.example.json to config/*.json, or pass --policy and --phone-book.');
    return 2;
  }

  const sessions = new ForkSessionPool(
    () => startSessionRuntime({ ...config.simulator, forkUrl, chainId }),
    {
      maxSessions: 1,
      acquireTimeoutMs: config.simulator.sessionWaitMs,
      stepTimeoutMs: config.simulator.timeoutMs,
      sessionTimeoutMs: config.simulator.sessionTimeoutMs,
      maxStartFailures: Math.max(1, config.simulator.maxRestarts),
      startFailureWindowMs: config.simulator.restartWindowMs,
    },
  );

  const orchestrator = createOrchestrator({
    resolver: { materializeExecutionIntent: async (intent) => parseExecutionIntent(intent) },
    accessLayer: { checkStep: async () => ({ allowed: true }) },
    policyEngine: createPolicyEngineAdapter({
      ...policy,
      onDecision: ({ stage, stepIndex, result }) => {
        if (!result.success) err(`HOST ONLY ${stage} step ${stepIndex}: ${result.reason}`);
      },
    }),
    simulator: sessions,
    approvalManager: { requestApproval: askApproval },
    walletExecutionAdapter: createLocalWallet(process.env['DEV_WALLET_RPC_URL'] ?? forkUrl),
    logger,
  });

  const intent = JSON.parse(await readFile(intentPath, 'utf8')) as UnresolvedExecutionIntent;
  try {
    const { result, hostOnly } = await orchestrator.run(intent, {
      userId: 'dev-user',
      sessionId: `dev-${process.pid}`,
      source: 'USER',
    });
    if (hostOnly.error instanceof SimulatorError) err(`HOST ONLY simulator: ${hostOnly.error.code} ${hostOnly.error.message}`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.status === 'execution_succeeded' ? 0 : 1;
  } finally {
    await sessions.close();
  }
}

main().then(
  (code) => process.exit(code),
  () => {
    err('orchestrate CLI failed');
    process.exit(1);
  },
);
