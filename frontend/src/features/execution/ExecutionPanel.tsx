import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { formatUnits } from 'viem';
import { useConnect, useConnection, useConnectors } from 'wagmi';
import { getAccount, getPublicClient, sendTransaction, switchChain } from 'wagmi/actions';
import { wagmiConfig } from '../wallet/wagmi';
import { executionController } from './controller';
import { claimAutomaticStart } from './automatic-start';
import { appConfig } from '../../config/env';
import { CopyButton } from '../../components/common/UI';

import type { RealtimeClient } from '../realtime/socket';
import type { ExecutionApi } from './api.js';
import { TransactionSteps } from './TransactionSteps.js';
import { noticeText, reasonText, statusText } from './labels.js';
import { pendingKey, type PendingHashStore, type RunnerOutcome, type RunnerProgress, type WalletPort } from './runner.js';
import { compactAmount, formatSignedEth, formatTokenChange, shortAddress } from './transaction.js';
import {
  FINAL_STATUSES,
  type Hex,
  type TicketUpdate,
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
  const [localBusy, setBusy] = useState(false);
  const [localOutcome, setOutcome] = useState<RunnerOutcome>();
  const shared = useSyncExternalStore(executionController.subscribe, () => executionController.get(ticketId), () => executionController.get(ticketId));
  const busy = localBusy || shared.busy;
  const progress = shared.progress;
  const outcome = localOutcome ?? shared.outcome;
  const [recoveryHash, setRecoveryHash] = useState('');
  const now = useNow(1_000);

  const wallet = useMemo<WalletPort>(() => ({
    account: () => wagmiConfig ? getAccount(wagmiConfig).address : undefined,
    chainId: () => wagmiConfig ? getAccount(wagmiConfig).chainId : undefined,
    switchChain: async (chainId) => {
      if (!wagmiConfig) throw new Error('Wallet unavailable');
      await switchChain(wagmiConfig, { chainId });
    },
    preflight: async (parameters) => {
      const publicClient = wagmiConfig && getPublicClient(wagmiConfig, { chainId: parameters.chainId });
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
    sendTransaction: (parameters) => {
      if (!wagmiConfig) throw new Error('Wallet unavailable');
      return sendTransaction(wagmiConfig, parameters);
    },
  }), []);

  useEffect(() => {
    if (!update || update.ticket.executionMode === 'autopay' || !connected || busy || FINAL_STATUSES.has(update.ticket.status) ||
        connection.address?.toLowerCase() !== update.ticket.account.address.toLowerCase()) return;
    if (executionController.takeStart(ticketId) && claimAutomaticStart(ticketId)) {
      void executionController.run(update, { api, wallet, pending: pendingStore, waitFor });
    }
  }, [update, connected, busy, connection.address, ticketId, api, wallet, waitFor]);

  if (refused === 401) return <Notice tone="warn">Please sign in to review this request.</Notice>;
  if (refused !== undefined) return <Notice tone="warn">{reasonText('ticket_not_found')}</Notice>;
  if (!update) return <Notice>Loading request…</Notice>;

  const { ticket, steps } = update;
  const final = FINAL_STATUSES.has(ticket.status);
  const signingStep = steps.find((step) => step.status === 'signing');
  const keptHash = signingStep && pendingStore.get(pendingKey(ticket.id, signingStep.stepIndex));
  const validRecoveryHash = /^0x[0-9a-fA-F]{64}$/.test(recoveryHash.trim());
  const expected = ticket.account.address;
  const rightAccount = connection.address?.toLowerCase() === expected.toLowerCase();
  const awaitingSignature = ticket.status === 'awaiting_approval';
  const expiresIn = awaitingSignature ? Math.max(0, ticket.expiresAt - now) : undefined;
  const canAct = !final && expiresIn !== 0;
  const canWalletSign = canAct && ticket.executionMode !== 'autopay';
  const simulation = ticket.simulation;
  const network = appConfig.chains.find((chain) => chain.id === ticket.chainId)?.name ?? `Network ${ticket.chainId}`;
  const notices = new Set(simulation?.simulation.notices);
  const balanceDetails = ['token_balance_unavailable', 'eth_change_unexplained'].filter((code) => notices.delete(code));
  const balanceIncomplete = notices.delete('balance_changes_unexplained') || balanceDetails.length > 0 ||
    simulation?.simulation.balanceChangesExplained === false;
  // The summary has batch-level notices. Mixed batches cannot attribute these to a particular step.
  const contractOnly = !!simulation?.steps.length && simulation.steps.every((step) => step.kind === 'contract_call');
  const intentionalContractNotice = contractOnly && notices.delete('recipient_is_contract');
  const totals = simulation?.total;
  const nativeChange = totals && formatSignedEth(totals.nativeChange);
  const estimatedFees = totals && `${formatUnits(BigInt(totals.gasCost), 18)} ETH`;
  const maxFees = totals && `${formatUnits(BigInt(totals.maxGasCost), 18)} ETH`;
  const nothingSent = ticket.executedSteps === 0 && steps.length === 0;
  const sendLabel = awaitingSignature ? 'Open wallet to sign' : 'Continue sending';
  // Once something is on chain it cannot be undone: only the rest can be cancelled.
  const cancelLabel = !nothingSent ? 'Cancel the rest' : 'Decline';

  async function run(start: TicketUpdate) {
    if (busy) return;
    setOutcome(undefined);
    await executionController.run(start, { api, wallet, pending: pendingStore, waitFor });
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
      <header className="card review-overview">
        <div className="panel-header">
          <h1>{!canAct ? 'Transaction details' : ticket.transactionRequests.length === 1 ? 'Review transaction' : 'Review transactions'}</h1>
          <span className={`badge badge-${expiresIn === 0 ? 'expired' : ticket.status}`}>
            {awaitingSignature && expiresIn !== 0 ? 'Waiting for your signature' : statusText(expiresIn === 0 ? 'expired' : ticket.status)}
          </span>
          {!connected && <span className="live off">Reconnecting…</span>}
        </div>
        <div className="review-meta">
          <span>{network} · <code>{shortAddress(expected)}</code>{canAct && rightAccount && <span className="ok"> · Connected</span>}</span>
          {expiresIn !== undefined && expiresIn > 0 && (
            <time className={expiresIn < 60_000 ? 'warn' : 'muted'} dateTime={new Date(ticket.expiresAt).toISOString()}>
              Expires in {formatDuration(expiresIn)}
            </time>
          )}
        </div>
        {canWalletSign && (connection.address ? (
          !rightAccount && <p className="warn">
            Connected: <code>{shortAddress(connection.address)}</code>. Switch to the signing wallet to continue.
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
        ))}
        {totals && nativeChange && estimatedFees && maxFees && (
          <dl className="review-totals">
            <TotalRow label={BigInt(totals.nativeChange) < 0n ? 'Net ETH outflow' : 'Net ETH change'} value={nativeChange} note="Fees included" />
            {totals.tokenChanges.map((change) => (
              <TotalRow key={change.token} label="Net token change" value={formatTokenChange(change)} />
            ))}
            <TotalRow label="Estimated network fee" value={estimatedFees} note={maxFees === estimatedFees ? undefined : `Maximum ${compactAmount(maxFees)}`} />
          </dl>
        )}
      </header>

      {simulation && (
        <>
          {simulation.originalOutcomes?.some((step) => step.executableStep === null) && (
            <ul className="notice warn excluded-steps">
              {simulation.originalOutcomes.filter((step) => step.executableStep === null).map((step) => (
                <li key={step.step}>
                  Original step {step.step} was excluded from this ticket ({step.status.replaceAll('_', ' ')}).
                  {step.reasonCode && ` ${reasonText(step.reasonCode)}`}
                </li>
              ))}
            </ul>
          )}
          {balanceIncomplete && (
            <details className="notice warn review-warnings">
              <summary>Balance verification incomplete</summary>
              {balanceDetails.length > 0
                ? <ul>{balanceDetails.map((code) => <li key={code}>{noticeText(code)}</li>)}</ul>
                : <p>{noticeText('balance_changes_unexplained')}</p>}
            </details>
          )}
          {notices.size > 0 && <ul className="notice warn excluded-steps">
            {[...notices].map((code) => <li key={code}>{noticeText(code)}</li>)}
          </ul>}
          {intentionalContractNotice && <p className="notice muted">This request calls contract code.</p>}
        </>
      )}

      {!!ticket.warnings?.length && <ul className="notice warn">{ticket.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      <p className="muted">{steps.filter((step) => step.status === 'confirmed').length} confirmed · {steps.filter((step) => step.status === 'submitted').length} pending · {steps.filter((step) => step.status === 'skipped').length} skipped</p>
      {ticket.executionMode === 'autopay' && !final && <Notice>Autopay is handling this request within your configured limits.</Notice>}
      <TransactionSteps ticket={ticket} records={steps}
        waitingForWalletStep={busy && progress?.phase === 'waiting_for_wallet' ? progress.stepIndex : undefined} />

      {ticket.reasonCode && <Notice tone={ticket.status === 'succeeded' ? undefined : 'warn'}>{reasonText(ticket.reasonCode)}</Notice>}
      {update.notice && <Notice tone="warn">{reasonText(update.notice.code)}</Notice>}
      {canAct && progress && <Notice>{progressText(progress)}</Notice>}
      {canAct && outcome && <OutcomeNotice outcome={outcome} />}

      {canWalletSign && signingStep?.attemptId && progress?.phase !== 'waiting_for_wallet' && (
        <form className="card" onSubmit={(event) => { event.preventDefault(); void recover(); }}>
          <label htmlFor="recovery-hash">Transaction hash from wallet activity</label>
          <input id="recovery-hash" value={recoveryHash} onChange={(event) => setRecoveryHash(event.target.value)}
            placeholder="0x…" autoComplete="off" spellCheck={false} disabled={busy} />
          <button type="submit" disabled={busy || !validRecoveryHash}>Report transaction hash</button>
        </form>
      )}

      {canAct && (
        <div className="row actions">
          {canWalletSign && <button
            type="button"
            className="primary"
            disabled={busy || !rightAccount || (signingStep !== undefined && !keptHash) || (expiresIn !== undefined && expiresIn <= 0)}
            onClick={() => void run(update)}
          >
            {sendLabel}
          </button>}
          <button type="button" disabled={busy || signingStep !== undefined} onClick={() => void reject()}>
            {cancelLabel}
          </button>
        </div>
      )}

      <details className="card muted">
        <summary>Technical details</summary>
        <p>Request {ticket.requestId} · ticket {ticket.id}</p>
        <p>Chain ID {ticket.chainId}</p>
        <p>Signing wallet <code className="wrap">{expected}</code> <CopyButton value={expected} label="Copy signing wallet address" /></p>
        {canAct && connection.address && !rightAccount && <p>Connected wallet <code className="wrap">{connection.address}</code> <CopyButton value={connection.address} label="Copy connected wallet address" /></p>}
        {simulation && <p>Simulation block {simulation.simulation.blockNumber}</p>}
        {nativeChange && compactAmount(nativeChange) !== nativeChange && <p>Exact net ETH change {nativeChange}</p>}
        {estimatedFees && compactAmount(estimatedFees) !== estimatedFees && <p>Exact estimated network fee {estimatedFees}</p>}
        {maxFees && maxFees !== estimatedFees && compactAmount(maxFees) !== maxFees && <p>Exact maximum network fee {maxFees}</p>}
        {totals?.tokenChanges.filter((change) => {
          const exact = formatTokenChange(change);
          return compactAmount(exact) !== exact;
        }).map((change) => <p key={change.token}>Exact token change {formatTokenChange(change)}</p>)}
        {!!simulation?.simulation.notices.length && <p>Simulation notice codes <code className="wrap">{simulation.simulation.notices.join(', ')}</code></p>}
        <p>Intent hash <code className="wrap">{ticket.intentHash}</code></p>
      </details>
    </section>
  );
}

function TotalRow({ label, value, note }: { readonly label: string; readonly value: string; readonly note?: string | undefined }) {
  return <div><dt>{label}</dt><dd><strong>{compactAmount(value)}</strong>{note && <small>{note}</small>}</dd></div>;
}

function Notice({ children, tone }: { readonly children: React.ReactNode; readonly tone?: 'warn' | undefined }) {
  return <p className={`notice ${tone ?? ''}`}>{children}</p>;
}

function OutcomeNotice({ outcome }: { readonly outcome: RunnerOutcome }) {
  switch (outcome.outcome) {
    case 'submitted':
      return <Notice>Wallet requests completed. Pending transactions are tracked in Activity.</Notice>;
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
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
