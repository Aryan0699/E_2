import { navigateToTicket } from '../../app/router';
import { getAccount, sendTransaction, switchChain } from 'wagmi/actions';
import { wagmiConfig } from '../wallet/wagmi';
import { executionController } from './controller.js';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { claimAutomaticStart } from './automatic-start.js';
import { formatUnits } from 'viem';
import { useConnect, useConnection, useConnectors } from 'wagmi';

import type { RealtimeClient } from '../realtime/socket';
import type { ExecutionApi } from './api.js';
import { noticeText, reasonText, statusText } from './labels.js';
import { type PendingHashStore, type RunnerOutcome, type RunnerProgress, type WalletPort } from './runner.js';
import { describeRequest, formatSignedEth, formatTokenChange, shortAddress } from './transaction.js';
import {
  FINAL_STATUSES,
  type DroppedStep,
  type Hex,
  type SimulationSummary,
  type StepRecord,
  type TicketUpdate,
  type TransactionRequest,
} from './types.js';
import { useTicket } from './useTicket.js';

/** localStorage, falling back to memory when storage is blocked (private windows). */
const pendingStore: PendingHashStore = (() => {
  const memory = new Map<string, string>();
  const storage = (): Storage | undefined => {
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  };
  return {
    get: (key) => {
      try {
        return storage()?.getItem(key) ?? memory.get(key) ?? null;
      } catch {
        return memory.get(key) ?? null;
      }
    },
    set: (key, value) => {
      memory.set(key, value);
      try {
        storage()?.setItem(key, value);
      } catch {
        // memory copy is enough for this page
      }
    },
    remove: (key) => {
      memory.delete(key);
      try {
        storage()?.removeItem(key);
      } catch {
        // ignore
      }
    },
  };
})();

export function ExecutionPanel({
  api,
  client,
  ticketId,
  autoStart = false,
}: {
  readonly api: ExecutionApi;
  readonly client: RealtimeClient;
  readonly ticketId: string;
  readonly autoStart?: boolean;
}) {
  const { update, connected, refused, waitFor } = useTicket(client, ticketId);
  const connection = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const controller = useSyncExternalStore(executionController.subscribe, () => executionController.get(ticketId));
  const [cancelling, setCancelling] = useState(false);
  const [cancelOutcome, setCancelOutcome] = useState<RunnerOutcome>();
  const busy = controller.busy || cancelling;
  const progress = controller.progress;
  const outcome = cancelOutcome ?? controller.outcome;
  const now = useNow(1_000);

  const wallet = useMemo<WalletPort>(() => ({
    account: () => wagmiConfig ? getAccount(wagmiConfig).address : undefined,
    chainId: () => wagmiConfig ? getAccount(wagmiConfig).chainId : undefined,
    switchChain: async (chainId) => { if (!wagmiConfig) throw new Error('Wallet not configured'); await switchChain(wagmiConfig, { chainId }); },
    sendTransaction: async (parameters) => { if (!wagmiConfig) throw new Error('Wallet not configured'); return sendTransaction(wagmiConfig, parameters); },
  }), []);

  const run = useCallback((start: TicketUpdate) => executionController.run(start, { api, wallet, pending: pendingStore, waitFor }), [api, wallet, waitFor]);

  useEffect(() => {
    if (!autoStart || !update || !connected || busy || update.ticket.status !== 'awaiting_approval'
      || connection.address?.toLowerCase() !== update.ticket.account.address.toLowerCase()
      || update.ticket.expiresAt <= Date.now()) return;
    // Allow the simulation results to render first; StrictMode cleanup cancels an unstarted callback.
    const timer = window.setTimeout(() => {
      if (claimAutomaticStart(update.ticket.id)) void run(update);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoStart, update, connected, busy, connection.address, run]);

  if (refused === 401) return <Notice tone="warn">Please sign in to review this request.</Notice>;
  if (refused !== undefined) return <Notice tone="warn">{reasonText('ticket_not_found')}</Notice>;
  if (!update) return <Notice>Loading request…</Notice>;

  const { ticket, steps } = update;
  const final = FINAL_STATUSES.has(ticket.status);
  const waitingWallet = steps.some((step) => step.status === 'awaiting_wallet');
  const unsent = ticket.transactionRequests.some((item) => !steps.some((step) => step.stepIndex === item.stepIndex && step.status !== 'prepared'));
  const expected = ticket.account.address;
  const rightAccount = connection.address?.toLowerCase() === expected.toLowerCase();
  const expiresIn = ticket.status === 'awaiting_approval' ? Math.max(0, ticket.expiresAt - now) : undefined;
  const simulation = ticket.simulation;
  const dropped = ticket.plan?.droppedSteps ?? [];
  const originalCount = ticket.plan?.originalStepCount ?? ticket.stepCount;
  /** Every proposed step in the proposal's order: the ones to send and the ones removed after failing. */
  const proposalSteps = Array.from({ length: originalCount }, (_, offset): ProposalStep | undefined => {
    const number = offset + 1;
    const keptAt = ticket.plan ? ticket.plan.keptSteps.indexOf(number) : offset;
    const request = keptAt >= 0 ? ticket.transactionRequests[keptAt] : undefined;
    if (request) return { kind: 'kept', number, request };
    const removed = dropped.find((step) => step.stepIndex === number);
    return removed ? { kind: 'removed', number, step: removed } : undefined;
  }).filter((entry): entry is ProposalStep => entry !== undefined);
  // Button wording only. When steps were removed, say plainly what each choice does.
  const nothingSent = !steps.some((step) => step.txHash);
  const passing = `${ticket.stepCount} passing step${ticket.stepCount === 1 ? '' : 's'}`;
  const sendLabel = ticket.status !== 'awaiting_approval'
    ? 'Continue sending'
    : dropped.length > 0 ? `Send the ${passing}` : 'Open wallet';
  // Once something is on chain it cannot be undone: only the rest can be cancelled.
  const cancelLabel = !nothingSent ? 'Cancel the rest' : dropped.length > 0 ? 'Cancel all' : 'Decline';

  async function reject() {
    setCancelling(true);
    try {
      const result = await api.reject(ticket.id, 'user_rejected');
      setCancelOutcome(result.ok ? { outcome: 'refused', code: 'user_rejected', ticket: result.ticket } : { outcome: 'refused', code: result.code });
    } finally {
      setCancelling(false);
    }
  }

  return (
    <section className="panel">
      <header className="panel-header">
        <h1>Review transaction</h1>
        <span className={`badge badge-${ticket.status}`}>{statusText(ticket.status)}</span>
        <span className={`live ${connected ? 'on' : 'off'}`} title="Live updates">{connected ? 'live' : 'reconnecting…'}</span>
      </header>

      {expiresIn !== undefined && (
        <p className={expiresIn < 60_000 ? 'warn' : 'muted'}>
          {expiresIn > 0 ? `Start within ${formatDuration(expiresIn)}.` : 'This request has expired.'}
        </p>
      )}

      <div className="card">
        <h2>Wallet</h2>
        <p>Must be sent from <code title={expected}>{shortAddress(expected)}</code> on chain {ticket.chainId}.</p>
        {connection.address ? (
          <p className={rightAccount ? 'ok' : 'warn'}>
            Connected: <code title={connection.address}>{shortAddress(connection.address)}</code>
            {!rightAccount && ' — switch to the account above in your wallet.'}
          </p>
        ) : (
          <div className="row">
            {connectors.map((connector) => (
              <button key={connector.uid} type="button" onClick={() => connect.mutate({ connector })} disabled={connect.isPending}>
                Connect {connector.name}
              </button>
            ))}
            {connectors.length === 0 && <span className="warn">No browser wallet found.</span>}
          </div>
        )}
      </div>

      {ticket.progress && <p className="muted">{ticket.progress.confirmed} confirmed · {ticket.progress.submitted} pending · {ticket.progress.skipped} skipped · {ticket.progress.failed} failed</p>}
      {ticket.warnings?.map((warning, i) => <Notice key={i} tone="warn">{warning} You can reject the affected transaction in your wallet.</Notice>)}
      {waitingWallet && !progress && <Notice>A previous wallet request is unresolved. Check its transaction activity; it may have no open wallet popup.</Notice>}
      {simulation && (
        <div className="card">
          <h2>What the simulation found</h2>
          <dl className="grid">
            <dt>Your ETH</dt>
            <dd>{formatSignedEth(simulation.total.nativeChange)} <span className="muted">(gas included)</span></dd>
            {simulation.total.tokenChanges.map((change) => (
              <TotalRow key={change.token} label={change.symbol ?? shortAddress(change.token)} value={formatTokenChange(change)} />
            ))}
            <dt>Gas</dt>
            <dd>~{formatUnits(BigInt(simulation.total.gasCost), 18)} ETH <span className="muted">(at most {formatUnits(BigInt(simulation.total.maxGasCost), 18)})</span></dd>
            <dt>Checked at block</dt>
            <dd>{simulation.simulation.blockNumber}</dd>
          </dl>
          {simulation.simulation.intentChecks && simulation.simulation.intentChecks.length > 0 && (
            simulation.simulation.intentChecks.every((check) => check.passed)
              ? <p className="notice">{simulation.simulation.intentChecks.length} intent tests passed: checked that the deployed contract is in accordance with what you asked for.</p>
              : <p className="warn">{simulation.simulation.intentChecks.filter((c) => c.passed).length} of {simulation.simulation.intentChecks.length} intent tests passed. The deployed contract is NOT in accordance with what you asked for: {simulation.simulation.intentChecks.filter((c) => !c.passed).map((c) => c.id).join(', ')}.</p>
          )}
          {!simulation.simulation.balanceChangesExplained && (
            <p className="warn">Your balances moved in a way the steps do not explain. Read the notes below carefully.</p>
          )}
          {simulation.simulation.notices.length > 0 && (
            <ul className="notices">
              {simulation.simulation.notices.map((code) => <li key={code}>{noticeText(code)}</li>)}
            </ul>
          )}
        </div>
      )}

      {dropped.length > 0 && (
        <p className="notice warn">
          {dropped.length === 1 ? '1 step was' : `${dropped.length} steps were`} excluded by policy or simulation;
          the other {ticket.stepCount === 1 ? 'step was' : `${ticket.stepCount} steps were`} simulated again without {dropped.length === 1 ? 'it' : 'them'}.{' '}
          {ticket.status === 'awaiting_approval' && <>“{sendLabel}” sends only the steps marked ✓; “{cancelLabel}” sends nothing.</>}
        </p>
      )}

      <div className="card">
        <h2>Simulation, step by step{dropped.length > 0 ? ` (${ticket.stepCount} of ${originalCount} will be sent)` : ''}</h2>
        <ol className="steps">
          {proposalSteps.map((entry) => {
            if (entry.kind === 'kept') {
              const { request } = entry;
              const record = steps.find((step) => step.stepIndex === request.stepIndex);
              const simulated = simulation?.steps.find((step) => step.step === request.stepIndex);
              return (
                <li key={entry.number} value={entry.number}>
                  <StepTitle request={request} simulation={simulation} />
                  {simulated && <div className="ok">✓ Simulated: {formatSignedEth(simulated.nativeChange)}{simulated.tokenChanges.map((change) => `, ${formatTokenChange(change)}`).join('')}</div>}
                  <StepState record={record} />
                </li>
              );
            }
            const { step } = entry;
            return (
              <li key={entry.number} value={entry.number} className="removed-step">
                {step.to
                  ? <StepTitle request={{ stepIndex: step.stepIndex, chainId: ticket.chainId, from: ticket.account.address, to: step.to, value: step.value ?? '0', data: step.data ?? '0x' }} simulation={simulation} />
                  : <div className="step-title">Step {step.stepIndex}</div>}
                <div className="warn">✗ Would fail: {reasonText(step.reasonCode)}{step.simulated ? ` (simulation: ${step.simulated.status})` : ''}</div>
                <div className="muted">Removed — will not be sent.</div>
              </li>
            );
          })}
        </ol>
      </div>

      {ticket.reasonCode && <Notice tone={ticket.status === 'succeeded' ? undefined : 'warn'}>{reasonText(ticket.reasonCode)}</Notice>}
      {update.notice && <Notice tone="warn">{reasonText(update.notice.code)}</Notice>}
      {progress && <Notice>{progressText(progress)}</Notice>}
      {outcome && <OutcomeNotice outcome={outcome} />}

      {!final && (
        <div className="row actions">
          <button
            type="button"
            className="primary"
            hidden={!unsent || waitingWallet}
            disabled={busy || !rightAccount || (expiresIn !== undefined && expiresIn <= 0)}
            onClick={() => void run(update)}
          >
            {sendLabel}
          </button>
          <button type="button" disabled={waitingWallet || cancelling} onClick={() => void reject()}>
            {cancelLabel}
          </button>
        </div>
      )}

      <details className="muted">
        <summary>Technical details</summary>
        <p>Request {ticket.requestId} · ticket {ticket.id}</p>
        <p>Checked request: <code className="wrap">{ticket.intentHash}</code></p>
      </details>
    </section>
  );
}

type ProposalStep =
  | { readonly kind: 'kept'; readonly number: number; readonly request: TransactionRequest }
  | { readonly kind: 'removed'; readonly number: number; readonly step: DroppedStep };

function StepTitle({ request, simulation }: { readonly request: TransactionRequest; readonly simulation: SimulationSummary | null }) {
  const description = describeRequest(request, simulation);
  return (
    <div className="step-title">
      {description.kind === 'native_transfer' && <>Send {description.amount} to <code title={description.to}>{shortAddress(description.to)}</code></>}
      {description.kind === 'token_transfer' && <>Send {description.amount} {description.symbol ?? <code title={description.token}>{shortAddress(description.token)}</code>} to <code title={description.to}>{shortAddress(description.to)}</code></>}
      {description.kind === 'contract_deploy' && <>Deploy a new contract at <code title={description.creates}>{shortAddress(description.creates)}</code>{description.amount !== '0 ETH' && <> with {description.amount}</>}</>}
      {description.kind === 'contract_call' && <>Call <code title={description.to}>{shortAddress(description.to)}</code> ({description.selector}){description.amount !== '0 ETH' && <> with {description.amount}</>}</>}
    </div>
  );
}

function StepState({ record }: { readonly record: StepRecord | undefined }) {
  if (!record) return <div className="muted">Not sent yet</div>;
  const label = {
    prepared: 'Not sent yet',
    awaiting_wallet: 'Wallet response unresolved — check wallet activity',
    skipped: 'Skipped — rejected or cancelled',
    failed: 'Verification failed',
    submitted: 'Sent, waiting for the chain…',
    confirmed: `Confirmed in block ${record.blockNumber}`,
    reverted: 'Reverted on chain',
    mismatch: 'The wallet sent something different',
  }[record.status];
  return <div className={record.status === 'confirmed' ? 'ok' : record.status === 'submitted' ? 'muted' : 'warn'}>{label} {record.txHash && <code title={record.txHash}>{shortAddress(record.txHash)}</code>}</div>;
}

function TotalRow({ label, value }: { readonly label: string; readonly value: string }) {
  return <><dt>{label}</dt><dd>{value}</dd></>;
}

function Notice({ children, tone }: { readonly children: React.ReactNode; readonly tone?: 'warn' | undefined }) {
  return <p className={`notice ${tone ?? ''}`}>{children}</p>;
}

function OutcomeNotice({ outcome }: { readonly outcome: RunnerOutcome }) {
  switch (outcome.outcome) {
    case 'submitted':
      return <Notice>Wallet requests finished. Submitted transactions are being confirmed in the background.</Notice>;
    case 'succeeded':
      return <Notice>All steps are confirmed on chain.</Notice>;
    case 'failed':
      return <Notice tone="warn">{reasonText(outcome.ticket.reasonCode ?? 'tx_reverted')}</Notice>;
    case 'rejected_in_wallet':
      return <Notice tone="warn">{reasonText('wallet_rejected')}</Notice>;
    case 'refused':
      return <Notice tone="warn">{reasonText(outcome.code)}{outcome.blockingTicket && <>
        {' '}Ticket {outcome.blockingTicket.ticketId}, item {outcome.blockingTicket.stepIndex} holds the claim.
        {' '}<button type="button" onClick={() => navigateToTicket(outcome.blockingTicket!.ticketId)}>Open unresolved request</button>
        {' '}If it was signed, locate its hash in wallet Activity before retrying. A missing popup does not establish cancellation.
      </>}</Notice>;
    case 'wrong_account':
      return <Notice tone="warn">Switch your wallet to {shortAddress(outcome.expected)} and try again.</Notice>;
    case 'wallet_error':
      return <Notice tone="warn">Your wallet could not send step {outcome.stepIndex}. Check the item status. If the wallet outcome is uncertain, another request remains blocked.</Notice>;
    case 'report_failed':
      return <Notice tone="warn">Step {outcome.stepIndex} was sent ({shortAddress(outcome.txHash)}) but we could not record it. Press “Continue sending” to report it again; it will not be sent twice.</Notice>;
    case 'not_for_ticket':
      return <Notice tone="warn">{reasonText('tx_not_for_ticket')}</Notice>;
  }
}

function progressText(progress: RunnerProgress): string {
  switch (progress.phase) {
    case 'approving':
      return 'Preparing wallet handoff…';
    case 'switching_chain':
      return `Step ${progress.stepIndex}: switch your wallet to chain ${progress.chainId}…`;
    case 'waiting_for_wallet':
      return `Step ${progress.stepIndex}: confirm in your wallet…`;
    case 'reporting':
      return `Step ${progress.stepIndex}: sent, recording ${shortAddress(progress.txHash)}…`;
    case 'confirming':
      return `Step ${progress.stepIndex}: waiting for the chain to confirm ${shortAddress(progress.txHash as Hex)}…`;
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
