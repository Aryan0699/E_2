import { pino, type Logger } from 'pino';

import type {
  Approval,
  ApprovalRequest,
  Decision,
  HostContext,
  OrchestratorDependencies,
  PostPolicyInput,
  PrePolicyDecision,
  SimulationSessionPort,
  StepInput,
  UnresolvedExecutionIntent,
  WalletResult,
} from '../../../src/orchestrator/index.js';
import {
  ExecutionIntentSchema,
  hashExecutionIntent,
  type ExecutionIntent,
  type IntentHash,
  type SimulationReport,
} from '../../../src/simulator/index.js';

/** Distinctive values that must never reach the LLM-facing result or the logs. */
export const SECRET_ACCOUNT = '0xC0FFEE0000000000000000000000000000C0FFEE';
export const SECRET_RECIPIENT = '0xBADA550000000000000000000000000000BADA55';
export const SECRET_AMOUNT = '987654321987654321';
export const SECRET_ERROR = 'SECRET-ERROR-TEXT rpc https://user:pass@rpc.example';
export const SECRETS = [SECRET_ACCOUNT, SECRET_RECIPIENT, SECRET_AMOUNT, SECRET_ERROR, 'SECRET-ERROR-TEXT'];

export const CONTEXT: HostContext = { userId: 'user-1', walletId: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', sessionId: 'session-1', source: 'USER' };

export const RESOLVED: ExecutionIntent = ExecutionIntentSchema.parse({
  version: '1',
  requestId: 'req-1',
  chainId: 31337,
  account: { type: 'eoa', address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map(() => ({
    kind: 'native_transfer',
    to: SECRET_RECIPIENT,
    value: SECRET_AMOUNT,
    data: '0x',
  })),
});

/** What the Builder sends: recipients are still references. */
export const UNRESOLVED: UnresolvedExecutionIntent = {
  version: '1',
  requestId: 'req-1',
  chainId: 31337,
  account: { type: 'eoa', address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map((n) => ({ kind: 'native_transfer', to: `<Resolved${n}>`, value: SECRET_AMOUNT, data: '0x' })),
};

export function cut(intent: ExecutionIntent, steps: number): ExecutionIntent {
  return { ...intent, steps: intent.steps.slice(0, steps) };
}

/** A report for steps 1..n of RESOLVED, full of private values. */
export function reportFor(stepIndex: number, overrides: Partial<SimulationReport> = {}): SimulationReport {
  return {
    version: '1',
    simulationId: `sim-${stepIndex}`,
    requestId: 'req-1',
    intentHash: hashExecutionIntent(RESOLVED),
    chain: { chainId: 31337, blockNumber: '100', baseFeePerGas: '1' },
    account: { type: 'eoa', address: SECRET_ACCOUNT },
    outcome: { allSucceeded: true, failedStep: null },
    steps: Array.from({ length: stepIndex }, (_, offset) => ({
      index: offset + 1,
      kind: 'native_transfer' as const,
      status: 'success' as const,
      reasonCode: null,
      gasUsed: '21000',
      estimatedGasCost: '21000',
      maxGasCost: '21000',
    })),
    gas: { estimated: String(21_000 * stepIndex), maximum: String(21_000 * stepIndex) },
    accountState: {
      native: { before: SECRET_AMOUNT, after: '0', change: `-${SECRET_AMOUNT}` },
      tokens: [],
    },
    notices: ['recipient_is_contract'],
    checks: { stateRestored: true, balanceChangesExplained: true },
    durationMs: 1,
    ...overrides,
  };
}

export class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

type Behaviour<I, O> = (input: I) => Promise<O> | O;

/**
 * Recording fakes for every orchestrator dependency. `calls` is the global order of events; per-dependency
 * behaviour can be replaced per test.
 */
export class Harness {
  readonly calls: string[] = [];
  readonly logLines: string[] = [];
  readonly postInputs: PostPolicyInput[] = [];
  readonly approvalRequests: ApprovalRequest[] = [];
  readonly openedWith: ExecutionIntent[] = [];
  readonly contexts: HostContext[] = [];

  resolve: Behaviour<UnresolvedExecutionIntent, unknown> = () => structuredClone(RESOLVED);
  access: Behaviour<StepInput, Decision> = () => ({ allowed: true });
  pre: Behaviour<StepInput, PrePolicyDecision> = (input) => ({
    allowed: true,
    intentHash: hashExecutionIntent(input.resolvedIntent),
  });
  openSession: Behaviour<ExecutionIntent, void> = () => undefined;
  sessionStepCount: number | undefined;
  runStep: Behaviour<number, SimulationReport> = (stepIndex) => {
    const active = this.openedWith.at(-1) ?? RESOLVED;
    return reportFor(stepIndex, { intentHash: hashExecutionIntent(active) });
  };
  closeSession: () => Promise<void> | void = () => undefined;
  post: Behaviour<PostPolicyInput, Decision> = () => ({ allowed: true });
  approve: Behaviour<ApprovalRequest, Approval> = (request) => ({
    approved: true,
    intentHash: request.intentHash,
    approvalId: 'approval-1',
  });
  execute: Behaviour<ExecutionIntent, WalletResult> = (intent) => ({ ok: true, executedSteps: intent.steps.length });

  readonly logger: Logger = pino({ level: 'trace' }, { write: (line: string) => void this.logLines.push(line) });

  /** Parsed log lines. */
  logs(): Array<Record<string, unknown>> {
    return this.logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call === prefix || call.startsWith(`${prefix}:`)).length;
  }

  dependencies(): OrchestratorDependencies {
    return {
      resolver: {
        materializeExecutionIntent: async (intent, context) => {
          this.calls.push('resolve');
          this.contexts.push(context);
          return (await this.resolve(intent)) as ExecutionIntent;
        },
      },
      accessLayer: {
        checkStep: async (input) => {
          this.calls.push(`access:${input.stepIndex}`);
          const decision = await this.access(input);
          this.calls.push(`access_done:${input.stepIndex}`);
          return decision;
        },
      },
      policyEngine: {
        evaluatePreSimulation: async (input) => {
          this.calls.push(`pre:${input.stepIndex}`);
          const decision = await this.pre(input);
          this.calls.push(`pre_done:${input.stepIndex}`);
          return decision;
        },
        evaluatePostSimulation: async (input) => {
          this.calls.push(`post:${input.stepIndex}`);
          this.postInputs.push(input);
          const decision = await this.post(input);
          this.calls.push(`post_done:${input.stepIndex}`);
          return decision;
        },
      },
      simulator: {
        openSession: async (intent) => {
          this.calls.push('open');
          this.openedWith.push(intent);
          await this.openSession(intent);
          const session: SimulationSessionPort = {
            stepCount: this.sessionStepCount ?? intent.steps.length,
            fork: { pid: 4242, port: 45555 },
            runStep: async (stepIndex) => {
              this.calls.push(`sim:${stepIndex}`);
              return this.runStep(stepIndex);
            },
            close: async () => {
              this.calls.push('close');
              await this.closeSession();
            },
          };
          return session;
        },
      },
      approvalManager: {
        requestApproval: async (request) => {
          this.calls.push('approval');
          this.approvalRequests.push(request);
          return this.approve(request);
        },
      },
      walletExecutionAdapter: {
        execute: async (intent) => {
          this.calls.push('wallet');
          return this.execute(intent);
        },
      },
      logger: this.logger,
      logRawOutput: false,
      newRunId: () => 'run-1',
    };
  }
}

export const WRONG_HASH = `0x${'ab'.repeat(32)}` as IntentHash;

/** A deterministic fork that rejects selected original transactions and binds every report to its current candidate. */
export function partialFixture(steps: unknown, failedPositions: readonly number[]) {
  const harness = new Harness();
  const intent = ExecutionIntentSchema.parse({ ...RESOLVED, steps });
  const failed = new Set(failedPositions.map((position) => JSON.stringify(intent.steps[position - 1])));
  harness.resolve = () => structuredClone(intent);
  harness.runStep = (index) => {
    const active = harness.openedWith.at(-1)!;
    const rejected = failed.has(JSON.stringify(active.steps[index - 1]));
    const size = rejected ? active.steps.length : index;
    const report = reportFor(size, { intentHash: hashExecutionIntent(active) });
    return { ...report, outcome: { allSucceeded: !rejected, failedStep: rejected ? index : null },
      steps: report.steps.map((step, offset) => ({ ...step, kind: active.steps[offset]!.kind,
        status: offset >= index ? 'not_run' as const : rejected && offset === index - 1 ? 'rejected' as const : 'success' as const,
        reasonCode: rejected && offset === index - 1 ? 'not_enough_eth' : null,
        plainNativeRecipient: active.steps[offset]!.kind === 'native_transfer'
          && active.steps[offset]!.to.toLowerCase() !== active.account.address.toLowerCase(),
      })),
    };
  };
  return { harness, intent };
}
