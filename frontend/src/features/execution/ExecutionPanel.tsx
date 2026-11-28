import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatUnits } from 'viem';
import { useConnect, useConnection, useConnectors, usePublicClient, useSendTransaction, useSwitchChain } from 'wagmi';

import type { RealtimeClient } from '../realtime/socket';
import type { ExecutionApi } from './api.js';
import { noticeText, reasonText, statusText } from './labels.js';
import { pendingKey, runTicket, type PendingHashStore, type RunnerOutcome, type RunnerProgress, type WalletPort } from './runner.js';
import { describeRequest, formatSignedEth, formatTokenChange, shortAddress } from './transaction.js';
import {
  FINAL_STATUSES,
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
}: {
  readonly api: ExecutionApi;
  readonly client: RealtimeClient;
  readonly ticketId: string;
}) {
  const { update, connected, refused, waitFor } = useTicket(client, ticketId);
  const connection = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const switchChain = useSwitchChain();
  const publicClient = usePublicClient({ chainId: update?.ticket.chainId });
  const send = useSendTransaction();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<RunnerProgress>();
  const [outcome, setOutcome] = useState<RunnerOutcome>();
  const review = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const controller = new AbortController();
    review.current = controller;
    return () => controller.abort();
  }, [ticketId]);
  const [recoveryHash, setRecoveryHash] = useState('');
  const now = useNow(1_000);

  const wallet = useMemo<WalletPort>(() => ({
    account: () => connection.address,
    chainId: () => connection.chainId,
    switchChain: async (chainId) => {
      await switchChain.mutateAsync({ chainId });
    },
    preflight: async (parameters) => {
      if (!publicClient) throw new Error('No RPC client for the execution chain.');
      const [balance, pendingNonce, chainId, gas, fees] = await Promise.all([
        publicClient.getBalance({ address: parameters.account }),
        publicClient.getTransactionCount({ address: parameters.account, blockTag: 'pending' }),
        publicClient.getChainId(),
        publicClient.estimateGas({
          account: parameters.account, to: parameters.to, value: parameters.value, data: parameters.data,
        }),
        parameters.maxFeePerGas ?? publicClient.getGasPrice(),
      ]);
      if (chainId !== parameters.chainId) throw new Error('RPC chain does not match the execution chain.');
      if (parameters.gas !== undefined && parameters.gas < gas) throw new Error('Pinned gas is below the estimate.');
      if (balance < parameters.value + (parameters.gas ?? gas) * fees) {
        throw new Error('Insufficient balance for value and gas.');
      }
      if (!Number.isSafeInteger(pendingNonce) || pendingNonce < 0 ||
          (parameters.nonce !== undefined && parameters.nonce !== pendingNonce)) {
        throw new Error('Invalid pending nonce.');
      }
    },
    sendTransaction: (parameters) => send.mutateAsync(parameters),
  }), [connection.address, connection.chainId, switchChain, publicClient, send]);

  if (refused === 401) return <Notice tone="warn">Please sign in to review this request.</Notice>;
  if (refused !== undefined) return <Notice tone="warn">{reasonText('ticket_not_found')}</Notice>;
  if (!update) return <Notice>Loading request…</Notice>;

  const { ticket, steps } = update;
  const final = FINAL_STATUSES.has(ticket.status);
  const pendingStep = steps.some((step) => step.status === 'submitted');
  const signingStep = steps.find((step) => step.status === 'signing' && step.stepIndex === ticket.executedSteps + 1);
  const keptHash = signingStep && pendingStore.get(pendingKey(ticket.id, signingStep.stepIndex));
  const validRecoveryHash = /^0x[0-9a-fA-F]{64}$/.test(recoveryHash.trim());
  const expected = ticket.account.address;
  const rightAccount = connection.address?.toLowerCase() === expected.toLowerCase();
  const expiresIn = ticket.status === 'awaiting_approval' ? Math.max(0, ticket.expiresAt - now) : undefined;
  const simulation = ticket.simulation;
  const nothingSent = ticket.executedSteps === 0 && steps.length === 0;
  const sendLabel = ticket.status !== 'awaiting_approval' ? 'Continue sending' : 'Approve and send';
  // Once something is on chain it cannot be undone: only the rest can be cancelled.
  const cancelLabel = !nothingSent ? 'Cancel the rest' : 'Decline';

  async function run(start: TicketUpdate) {
    const reviewSignal = review.current?.signal;
    if (busy || !reviewSignal || reviewSignal.aborted) return;
    setBusy(true);
    setOutcome(undefined);
    try {
      setOutcome(await runTicket(start, { api, wallet, pending: pendingStore, waitFor, reviewSignal, onProgress: setProgress }));
    } finally {
      setBusy(false);
      setProgress(undefined);
    }
  }

  async function reject() {
    setBusy(true);
    try {
      const result = await api.reject(ticket.id, 'user_rejected');
      setOutcome(result.ok ? { outcome: 'refused', code: 'user_rejected', ticket: result.ticket } : { outcome: 'refused', code: result.code });
    } finally {
      setBusy(false);
    }
  }

  async function recover() {
    if (busy || !signingStep?.attemptId || !validRecoveryHash) return;
    setBusy(true);
    setOutcome(undefined);
    try {
      const result = await api.recoverStep(ticket.id, signingStep.stepIndex, signingStep.attemptId, recoveryHash.trim() as Hex);
      if (!result.ok) {
        setOutcome({ outcome: 'refused', code: result.code });
        return;
      }
      pendingStore.remove(pendingKey(ticket.id, signingStep.stepIndex));
      setRecoveryHash('');
      if (result.ticket.status === 'succeeded' || result.ticket.status === 'failed') {
        setOutcome({ outcome: result.ticket.status, ticket: result.ticket });
      }
    } catch {
      setOutcome({ outcome: 'refused', code: 'verifier_unavailable' });
    } finally {
      setBusy(false);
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
          {expiresIn > 0 ? `Approve within ${formatDuration(expiresIn)}.` : 'This request has expired.'}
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

      {simulation && (
        <div className="card">
          <h2>What the simulation found</h2>
          {simulation.originalOutcomes && (
            <ul>
              {simulation.originalOutcomes.map((step) => (
                <li key={step.step}>
                  Requested step {step.step}: {step.status}
                  {step.reasonCode && ` (${step.reasonCode})`}
                  {step.executableStep === null ? ' · excluded from wallet review' : ` · wallet step ${step.executableStep}`}
                </li>
              ))}
            </ul>
          )}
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
          {!simulation.simulation.balanceChangesExplained && (
            <p className="warn">The simulation could not verify all balance changes. Review the notes below before signing.</p> // disclaimer kind of 
          )}
          {simulation.simulation.notices.length > 0 && (
            <ul className="notices">
              {simulation.simulation.notices.map((code) => <li key={code}>{noticeText(code)}</li>)}
            </ul>
          )}
        </div>
      )}

      <div className="card">
        <h2>Simulation, step by step</h2>
        <ol className="steps">
          {ticket.transactionRequests.map((request) => {
            const record = steps.find((step) => step.stepIndex === request.stepIndex);
            const simulated = simulation?.steps.find((step) => step.step === request.stepIndex);
            return (
              <li key={request.stepIndex} value={request.stepIndex}>
                <StepTitle request={request} simulation={simulation} />
                {simulated && <div className="ok">✓ Simulated: {formatSignedEth(simulated.nativeChange)}{simulated.tokenChanges.map((change) => `, ${formatTokenChange(change)}`).join('')}</div>}
                <StepState record={record} done={request.stepIndex <= ticket.executedSteps}
                  waitingForWallet={busy && progress?.phase === 'waiting_for_wallet' && progress.stepIndex === request.stepIndex} />
              </li>
            );
          })}
        </ol>
      </div>

      {ticket.reasonCode && <Notice tone={ticket.status === 'succeeded' ? undefined : 'warn'}>{reasonText(ticket.reasonCode)}</Notice>}
      {update.notice && <Notice tone="warn">{reasonText(update.notice.code)}</Notice>}
      {progress && <Notice>{progressText(progress)}</Notice>}
      {outcome && <OutcomeNotice outcome={outcome} />}

      {!final && signingStep?.attemptId && progress?.phase !== 'waiting_for_wallet' && (
        <form className="card" onSubmit={(event) => { event.preventDefault(); void recover(); }}>
          <label htmlFor="recovery-hash">Transaction hash from wallet activity</label>
          <input id="recovery-hash" value={recoveryHash} onChange={(event) => setRecoveryHash(event.target.value)}
            placeholder="0x…" autoComplete="off" spellCheck={false} disabled={busy} />
          <button type="submit" disabled={busy || !validRecoveryHash}>Report transaction hash</button>
        </form>
      )}

      {!final && (
        <div className="row actions">
          <button
            type="button"
            className="primary"
            disabled={busy || !rightAccount || (signingStep !== undefined && !keptHash) || (expiresIn !== undefined && expiresIn <= 0)}
            onClick={() => void run(update)}
          >
            {sendLabel}
          </button>
          <button type="button" disabled={busy || pendingStep || signingStep !== undefined} onClick={() => void reject()}>
            {cancelLabel}
          </button>
        </div>
      )}

      <details className="muted">
        <summary>Technical details</summary>
        <p>Request {ticket.requestId} · ticket {ticket.id}</p>
        <p>You approve exactly this checked request: <code className="wrap">{ticket.intentHash}</code></p>
      </details>
    </section>
  );
}

function StepTitle({ request, simulation }: { readonly request: TransactionRequest; readonly simulation: SimulationSummary | null }) {
  const description = describeRequest(request, simulation);
  return (
    <div className="step-title">
      {description.kind === 'native_transfer' && <>Send {description.amount} to <code title={description.to}>{shortAddress(description.to)}</code></>}
      {description.kind === 'token_transfer' && <>Send {description.amount} {description.symbol ?? <code title={description.token}>{shortAddress(description.token)}</code>} to <code title={description.to}>{shortAddress(description.to)}</code></>}
      {description.kind === 'contract_call' && <>Call <code title={description.to}>{shortAddress(description.to)}</code> ({description.selector}){description.amount !== '0 ETH' && <> with {description.amount}</>}</>}
    </div>
  );
}

function StepState({ record, done, waitingForWallet }: { readonly record: StepRecord | undefined; readonly done: boolean; readonly waitingForWallet: boolean }) {
  if (!record) return <div className="muted">{done ? 'Confirmed' : 'Not sent yet'}</div>;
  const label = {
    claiming: 'Preparing wallet request',
    signing: waitingForWallet ? 'Waiting for wallet confirmation…' : 'Broadcast status uncertain — check your wallet activity',
    submitted: 'Sent, waiting for the chain…',
    confirmed: `Confirmed in block ${record.blockNumber}`,
    reverted: 'Reverted on chain',
    mismatch: 'The wallet sent something different',
  }[record.status];
  return (
    <div className={record.status === 'confirmed' ? 'ok' : record.status === 'submitted' ? 'muted' : 'warn'}>
      {label} {record.txHash ? <code title={record.txHash}>{shortAddress(record.txHash)}</code> : null}
    </div>
  );
}

function TotalRow({ label, value }: { readonly label: string; readonly value: string }) {
  return <><dt>{label}</dt><dd>{value}</dd></>;
}

function Notice({ children, tone }: { readonly children: React.ReactNode; readonly tone?: 'warn' | undefined }) {
  return <p className={`notice ${tone ?? ''}`}>{children}</p>;
}

function OutcomeNotice({ outcome }: { readonly outcome: RunnerOutcome }) {
  switch (outcome.outcome) {
    case 'paused':
      return null;
    case 'succeeded':
      return <Notice>All steps are confirmed on chain.</Notice>;
    case 'failed':
      return <Notice tone="warn">{reasonText(outcome.ticket.reasonCode ?? 'tx_reverted')}</Notice>;
    case 'rejected_in_wallet':
      return <Notice tone="warn">{reasonText('wallet_rejected')}</Notice>;
    case 'refused':
      return <Notice tone="warn">{reasonText(outcome.code)}</Notice>;
    case 'wrong_account':
      return <Notice tone="warn">Switch your wallet to {shortAddress(outcome.expected)} and try again.</Notice>;
    case 'preflight_failed':
      return <Notice tone="warn">Live network preflight failed before step {outcome.stepIndex}. Nothing was sent; check your balance and try again.</Notice>;
    case 'uncertain_broadcast':
      return <Notice tone="warn">The wallet response for step {outcome.stepIndex} was interrupted. If the transaction appears in your wallet activity, report its confirmed hash below.</Notice>;
    case 'report_failed':
      return <Notice tone="warn">Step {outcome.stepIndex} was sent ({shortAddress(outcome.txHash)}) but we could not record it. Press “Continue sending” to report it again; it will not be sent twice.</Notice>;
    case 'not_for_ticket':
      return <Notice tone="warn">{reasonText('tx_not_for_ticket')}</Notice>;
  }
}

function progressText(progress: RunnerProgress): string {
  switch (progress.phase) {
    case 'switching_chain':
      return `Step ${progress.stepIndex}: switch your wallet to chain ${progress.chainId}…`;
    case 'preflight':
      return `Step ${progress.stepIndex}: checking live network balance and gas…`;
    case 'claiming':
      return `Step ${progress.stepIndex}: reserving step before wallet prompt…`;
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
