/**
 * Development run of the whole access layer for one intent:
 *
 *   resolve → per step [access ∥ pre-policy] → simulate on a private fork → post-policy → approval → wallet
 *
 *   npm run orchestrate -- [--prepare] [--yes] [--trace] [--user <id>] [--host-record <file>] [--policy <file>] [--phone-book <file>] <intent.json>
 *
 * --prepare: run every check, then stop at the handoff (`awaiting_signature`), as the real flow does when the user's own
 *            wallet signs. Prints the unsigned transactions the wallet would be asked to send (stderr, HOST ONLY) and
 *            never approves or sends anything. No DEV_WALLET_PRIVATE_KEY needed.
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
 * stdout: the LLM-facing result only.
 * stderr: logs from the shared logger (core/src/logger; --trace = every stage, pretty), the approval screen, and
 *         host-only policy messages. The policy messages are printed for the developer but never logged: they can
 *         contain private notes.
 * Every run is stored in the app database (orchestrator_runs: raw_json + final_json; encrypted, key in the OS keyring)
 * and its id printed. With --prepare, its execution ticket (awaiting approval) is stored in the same transaction.
 * --save: accepted for older commands; has no effect (saving always happens).
 * --user <id>: who owns the run and ticket. Default: the intent's account address in lowercase, which is the userId of
 *         that wallet once it signs in to the app (npm run http).
 * --host-record <file>: writes the host-only record (resolved intent, decisions, reports; private) to a file.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { createPublicClient, createWalletClient, http, isAddressEqual, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { ConfigError, loadConfig } from '../src/config/env.js';
import { createLogger, setLogger, type Logger } from '../src/logger/logger.js';
import { createPolicyEngineAdapter } from '../src/orchestrator/adapters/policy-engine.adapter.js';
import {
  createOrchestrator,
  type Approval,
  type ApprovalRequest,
  type UnresolvedExecutionIntent,
  type WalletResult,
} from '../src/orchestrator/index.js';
import { closeDatabase } from '../src/db/index.js';
import { loadPolicyConfiguration } from '../src/policy/index.js';
import { recordPreparedRun } from '../src/execution/index.js';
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
    prepare: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    trace: { type: 'boolean', default: false },
    save: { type: 'boolean', default: false }, // no effect: every run is saved
    user: { type: 'string' },
    'host-record': { type: 'string' },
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
function createLocalWallet(rpcUrl: string | undefined, logger: Logger) {
  const log = logger.child({ module: 'dev.wallet' });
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
          log.info({
            stepIndex: offset + 1,
            status: receipt.status,
            txHash: hash,
            blockNumber: receipt.blockNumber.toString(),
          }, 'transaction mined');
          if (receipt.status !== 'success') {
            return { ok: false, failedStep: offset + 1, executedSteps: offset, reasonCode: 'step_reverted' };
          }
        } catch {
          log.warn({ stepIndex: offset + 1, reasonCode: 'send_failed' }, 'transaction not sent');
          return { ok: false, failedStep: offset + 1, executedSteps: offset, reasonCode: 'send_failed' };
        }
      }
      return { ok: true, executedSteps: intent.steps.length };
    },
  };
}

async function main(): Promise<number> {
  const loaded = loadConfig();
  // --trace: every stage start/finish, readable. Otherwise LOG_LEVEL / LOG_PRETTY apply as usual.
  const config = values.trace
    ? { ...loaded, log: { ...loaded.log, level: 'debug' as const, pretty: true } }
    : loaded;
  const logger = createLogger(config.log, { service: 'orchestrate-cli', fd: 2 });
  setLogger(logger);
  const intentPath = positionals[0];
  if (!intentPath) {
    err('usage: npm run orchestrate -- [--prepare] [--yes] [--trace] [--user <id>] [--host-record <file>] [--policy <file>] [--phone-book <file>] <intent.json>');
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

  const sessionLog = logger.child({ module: 'simulator.sessions' });
  const sessions = new ForkSessionPool(
    () => startSessionRuntime({ ...config.simulator, forkUrl, chainId }),
    {
      maxSessions: 1,
      acquireTimeoutMs: config.simulator.sessionWaitMs,
      stepTimeoutMs: config.simulator.timeoutMs,
      sessionTimeoutMs: config.simulator.sessionTimeoutMs,
      maxStartFailures: Math.max(1, config.simulator.maxRestarts),
      startFailureWindowMs: config.simulator.restartWindowMs,
      // Codes and local pid/port only.
      onEvent: (event) => {
        const { type, ...fields } = event;
        sessionLog.debug({ event: type, ...fields }, 'simulation session pool event');
      },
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
    walletExecutionAdapter: createLocalWallet(process.env['DEV_WALLET_RPC_URL'] ?? forkUrl, logger),
    logger,
  });

  const intent = JSON.parse(await readFile(intentPath, 'utf8')) as UnresolvedExecutionIntent;
  try {
    // Who owns the run and its ticket. A signed-in user's id is their wallet address in lowercase (src/auth.ts), so by
    // default the ticket belongs to the intent's account: signing in with that wallet in the app shows it.
    const intentAccount = (intent as { account?: { address?: unknown } }).account?.address;
    const userId = values.user ?? (typeof intentAccount === 'string' ? intentAccount.toLowerCase() : 'dev-user');
    const context = { userId, walletId: userId, sessionId: `dev-${process.pid}`, source: 'USER' };
    const run = values.prepare ? await orchestrator.prepare(intent, context) : await orchestrator.run(intent, context);
    const { result, hostOnly } = run;
    if (hostOnly.handoff) {
      // The user's own view of what their wallet would be asked to send. Real values: never logged.
      err('');
      err('──────── HANDOFF (HOST ONLY) · unsigned, for the user\'s wallet ────────');
      err(`intent hash ${hostOnly.handoff.intentHash}   chain ${hostOnly.handoff.chainId}`);
      for (const dropped of hostOnly.handoff.plan.droppedSteps) {
        err(`removed: step ${dropped.stepIndex} (${dropped.kind}) failed in simulation: ${dropped.reasonCode}`);
      }
      if (hostOnly.handoff.plan.droppedSteps.length > 0) {
        err(`kept: proposal steps ${hostOnly.handoff.plan.keptSteps.join(', ')} (checked again without the removed ones)`);
      }
      for (const request of hostOnly.handoff.transactionRequests) err(JSON.stringify(request));
      err('────────────────────────────────────────────────────────────────────────');
    }
    {
      // Always saved. Run and ticket in one transaction: the ticket reads its requests, plan and simulation from the
      // run's final_json.
      const { runId, ticket } = recordPreparedRun({ run, raw: intent, context, ttlMs: config.execution.ticketTtlMs });
      err(`run stored in orchestrator_runs with id ${runId}`);
      if (ticket) {
        err(`ticket stored in execution_tickets with id ${ticket.id} (${ticket.status}, expires ${new Date(ticket.expiresAt).toISOString()})`);
      }
      closeDatabase();
    }
    if (hostOnly.error instanceof SimulatorError) err(`HOST ONLY simulator: ${hostOnly.error.code} ${hostOnly.error.message}`);
    if (values['host-record']) {
      const { error, ...record } = hostOnly;
      const errorSummary = error === undefined
        ? undefined
        : error instanceof SimulatorError
          ? { name: error.name, code: error.code, stage: error.stage }
          : { name: error instanceof Error ? error.name : typeof error };
      await writeFile(values['host-record'], `${JSON.stringify({ ...record, error: errorSummary }, null, 2)}\n`, { mode: 0o600 });
      err(`host-only record written to ${values['host-record']} (private: contains real addresses and amounts)`);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    const done = values.prepare ? 'awaiting_signature' : 'execution_succeeded';
    return result.status === done ? 0 : 1;
  } finally {
    await sessions.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof ConfigError) {
      err(`orchestrate CLI failed: ConfigError\n${error.message}`);
      process.exit(1);
    }
    // Name and code only: messages can hold private values or RPC URLs.
    const code = (error as { code?: unknown } | null)?.code;
    err(`orchestrate CLI failed: ${error instanceof Error ? error.name : typeof error}${typeof code === 'string' ? ` (${code})` : ''}`);
    process.exit(1);
  },
);
