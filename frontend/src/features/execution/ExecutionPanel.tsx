import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { formatUnits } from 'viem';
import { useConnect, useConnection, useConnectors } from 'wagmi';
import { getAccount, getPublicClient, sendTransaction, switchChain } from 'wagmi/actions';
import { wagmiConfig } from '../wallet/wagmi';
import { executionController } from './controller';
import { claimAutomaticStart } from './automatic-start';
import { appConfig } from '../../config/env';
import { CopyButton } from '../../components/common/UI';
import { Info, Wallet } from 'lucide-react';
import { navigateToTicket, parseCurrentRoute } from '../../app/router';

import type { RealtimeClient } from '../realtime/socket';
import type { ExecutionApi } from './api.js';
import { TransactionSteps } from './TransactionSteps.js';
import { noticeText, reasonText, statusText } from './labels.js';
import { pendingKey, type PendingHashStore, type RunnerOutcome, type RunnerProgress, type WalletPort } from './runner.js';
import { compactAmount, describeRequest, formatSignedEth, formatTokenChange, shortAddress, type RequestDescription } from './transaction.js';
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
  variant = 'page',
  onFinal,
}: {
  readonly api: ExecutionApi;
  readonly client: RealtimeClient;
  readonly ticketId: string;
  /** 'card' is the compact version shown inside the chat; 'page' is the full review screen. */
  readonly variant?: 'page' | 'card';
  /** Called once the ticket reaches a final status (succeeded, failed, rejected, expired...). */
  readonly onFinal?: () => void;
}) {
  const { update, connected, refused } = useTicket(client, ticketId);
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
  const [blockingHash, setBlockingHash] = useState('');
  const [reconcileMessage, setReconcileMessage] = useState<string>();
  const [releaseConfirmation, setReleaseConfirmation] = useState<{
    ticketId: string; stepIndex: number; attemptId: string; walletRejected: boolean; isBlockingClaim: boolean;
  }>();
  const now = useNow(1_000);
  const isFinal = !!update && FINAL_STATUSES.has(update.ticket.status);
  useEffect(() => { if (isFinal) onFinal?.(); }, [isFinal, onFinal]);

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
      void executionController.run(update, { api, wallet, pending: pendingStore });
    }
  }, [update, connected, busy, connection.address, ticketId, api, wallet]);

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
  let balanceIncomplete = notices.delete('balance_changes_unexplained') || balanceDetails.length > 0 ||
    simulation?.simulation.balanceChangesExplained === false;
  // The summary has batch-level notices. Mixed batches cannot attribute these to a particular step.
  const contractOnly = !!simulation?.steps.length && simulation.steps.every((step) => step.kind === 'contract_call');
  // Recognised swaps, approvals and ETH wrapping are contract calls whose extra token change is the point
  // (e.g. LINK arriving from a swap). Show one plain note for them instead of generic warnings.
  const knownCalls = ticket.transactionRequests.length > 0 && ticket.transactionRequests.every((request) =>
    ['token_swap', 'token_approval', 'weth_deposit', 'weth_withdraw'].includes(describeRequest(request, simulation ?? null).kind));
  const expectedSwapNotices = knownCalls
    && ['contract_effects_not_fully_checked', 'unexpected_token', 'recipient_is_contract'].map((code) => notices.delete(code)).some(Boolean);
  // The "couldn't match" summary only stays when something other than the expected swap output is unexplained.
  if (expectedSwapNotices && balanceDetails.length === 0 && notices.size === 0) balanceIncomplete = false;
  const intentionalContractNotice = !knownCalls && contractOnly && notices.delete('recipient_is_contract');
  // Creating a contract is what the user asked for, so it reads as information, not as a warning.
  const contractNotices = ['contract_created', 'created_token'].filter((code) => notices.delete(code));
  const totals = simulation?.total;
  const nativeChange = totals && formatSignedEth(totals.nativeChange);
  const estimatedFees = totals && `${formatUnits(BigInt(totals.gasCost), 18)} ETH`;
  const maxFees = totals && `${formatUnits(BigInt(totals.maxGasCost), 18)} ETH`;
  const nothingSent = ticket.executedSteps === 0 && steps.length === 0;
  const sendLabel = awaitingSignature ? 'Open wallet to sign' : 'Continue sending';
  // Once something is on chain it cannot be undone: only the rest can be cancelled.
  const cancelLabel = !nothingSent ? 'Cancel the rest' : 'Decline';

  const hero = heroFor(
    ticket.transactionRequests.length === 1 ? describeRequest(ticket.transactionRequests[0]!, simulation ?? null) : undefined,
    ticket.transactionRequests.length,
    nativeChange,
  );

  async function run(start: TicketUpdate) {
    if (busy) return;
    setOutcome(undefined);
    setReconcileMessage(undefined);
    await executionController.run(start, { api, wallet, pending: pendingStore });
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
    setReconcileMessage(undefined);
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

  async function reconcileAttemptFor(targetTicketId: string, stepIndex: number, attemptId: string, isBlockingClaim: boolean) {
    if (busy) return;
    setBusy(true);
    setReconcileMessage(undefined);
    try {
      const kept = pendingStore.get(pendingKey(targetTicketId, stepIndex));
      if (kept) {
        const sep = kept.indexOf(':');
        const keptAttempt = sep < 0 ? undefined : kept.slice(0, sep);
        const keptTxHash = (sep < 0 ? kept : kept.slice(sep + 1)) as Hex;
        if (!keptAttempt || keptAttempt === attemptId) {
          const submitted = await api.submitStep(targetTicketId, stepIndex, keptTxHash, attemptId);
          if (submitted.ok) {
            pendingStore.remove(pendingKey(targetTicketId, stepIndex));
            if (isBlockingClaim) setOutcome(undefined);
            setReconcileMessage('Found saved transaction hash in browser storage and submitted it. You can retry now.');
            return;
          }
        }
      }
      if (!api.reconcileStep) {
        setReconcileMessage('Automatic reconciliation is unavailable. Paste the transaction hash or release the stale claim.');
        return;
      }
      const result = await api.reconcileStep(targetTicketId, stepIndex, attemptId);
      if (!result.ok) {
        setReconcileMessage(reasonText(result.code));
        return;
      }
      const rec = result.reconcile;
      if (rec?.outcome === 'recovered_on_chain' || rec?.outcome === 'released_unstarted' || rec?.outcome === 'already_settled') {
        pendingStore.remove(pendingKey(targetTicketId, stepIndex));
        if (isBlockingClaim) setOutcome(undefined);
        setReconcileMessage(
          rec.outcome === 'released_unstarted'
            ? 'The previous request never reached the wallet and was released. You can continue now.'
            : 'The previous transaction was found on-chain and settled. You can continue now.',
        );
      } else if (rec?.outcome === 'pending_mempool') {
        setReconcileMessage('A transaction from this wallet is pending in the mempool. Wait for confirmation or paste its hash.');
      } else if (rec?.outcome === 'possible_match') {
        setReconcileMessage(`A matching transaction was found, but it cannot be tied to this wallet attempt. Compare this hash with wallet activity before reporting it: ${rec.evidence?.txHash ?? 'hash unavailable'}`);
      } else if (rec?.outcome === 'not_found_on_chain') {
        const range = rec.evidence?.scannedFromBlock && rec.evidence?.scannedToBlock
          ? ` (checked blocks ${rec.evidence.scannedFromBlock}–${rec.evidence.scannedToBlock})`
          : '';
        setReconcileMessage(`No matching transaction found on-chain${range}. If MetaMask did not send it, you can release the stale request.`);
      }
    } catch {
      setReconcileMessage(reasonText('verifier_unavailable'));
    } finally {
      setBusy(false);
    }
  }

  async function releaseAttemptFor(targetTicketId: string, stepIndex: number, attemptId: string, walletRejected: boolean, isBlockingClaim: boolean) {
    if (busy) return;
    setBusy(true);
    setReconcileMessage(undefined);
    try {
      const result = await api.releaseClaim(targetTicketId, stepIndex, attemptId, walletRejected);
      if (!result.ok) {
        setReconcileMessage(reasonText(result.code));
        return;
      }
      if (isBlockingClaim) setOutcome(undefined);
      setReleaseConfirmation(undefined);
      setReconcileMessage(walletRejected ? 'Step cancelled and wallet lock released.' : 'Stale wallet claim released. You can try sending again.');
    } catch {
      setReconcileMessage(reasonText('conflict'));
    } finally {
      setBusy(false);
    }
  }

  function requestReleaseFor(targetTicketId: string, stepIndex: number, attemptId: string, walletRejected: boolean, isBlockingClaim: boolean, status: 'claiming' | 'signing') {
    if (pendingStore.get(pendingKey(targetTicketId, stepIndex))) {
      setReconcileMessage('A transaction hash is saved for this step. Report or check that transaction before releasing its wallet claim.');
      return;
    }
    if (status === 'claiming') {
      void releaseAttemptFor(targetTicketId, stepIndex, attemptId, walletRejected, isBlockingClaim);
      return;
    }
    setReleaseConfirmation({ ticketId: targetTicketId, stepIndex, attemptId, walletRejected, isBlockingClaim });
  }

  async function recoverBlockingHash(targetTicketId: string, stepIndex: number, attemptId: string) {
    const trimmed = blockingHash.trim();
    if (busy || !/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return;
    setBusy(true);
    setReconcileMessage(undefined);
    try {
      const result = await api.recoverStep(targetTicketId, stepIndex, attemptId, trimmed as Hex);
      if (!result.ok) {
        setReconcileMessage(reasonText(result.code));
        return;
      }
      pendingStore.remove(pendingKey(targetTicketId, stepIndex));
      setBlockingHash('');
      setOutcome(undefined);
      setReconcileMessage('Blocking transaction verified and settled. You can continue now.');
    } catch {
      setReconcileMessage(reasonText('verifier_unavailable'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`panel tx-panel ${variant === 'card' ? 'tx-panel-card' : ''}`}>
      <header className="tx-card-header">
        <div className="tx-card-top">
          <span className="tx-card-icon" aria-hidden><Wallet size={18} /></span>
          <div className="tx-card-heading">
            <h1>{!canAct ? 'Transaction details' : ticket.transactionRequests.length === 1 ? 'Review transaction' : 'Review transactions'}</h1>
            <span className={`badge badge-${expiresIn === 0 ? 'expired' : ticket.status}`}>
              {awaitingSignature && expiresIn !== 0 ? 'Waiting for your signature' : statusText(expiresIn === 0 ? 'expired' : ticket.status)}
            </span>
          </div>
          <span className="tx-network-pill">{network}</span>
        </div>
        {!connected && <span className="live off">Reconnecting…</span>}

        <div className="tx-hero">
          <span>{hero.verb}</span>
          <strong>{hero.amount}</strong>
          {hero.to && <span>{hero.toLabel ?? 'To'} <code>{shortAddress(hero.to)}</code></span>}
        </div>

        <dl className="tx-rows">
          <div><dt>From</dt><dd><code>{shortAddress(expected)}</code>{canAct && rightAccount && <span className="ok"> · Connected</span>}</dd></div>
          {hero.to && <div><dt>{hero.toRow ?? 'To'}</dt><dd><code>{shortAddress(hero.to)}</code> <CopyButton value={hero.to} label="Copy address" /></dd></div>}
          <div><dt>Network</dt><dd>{network}</dd></div>
          {expiresIn !== undefined && expiresIn > 0 && (
            <div><dt>Expires in</dt><dd><time className={expiresIn < 60_000 ? 'warn' : ''} dateTime={new Date(ticket.expiresAt).toISOString()}>{formatDuration(expiresIn)}</time></dd></div>
          )}
        </dl>

        {totals && nativeChange && estimatedFees && maxFees && (
          <dl className="tx-rows tx-totals">
            <div><dt>Estimated network fee</dt><dd>{compactAmount(estimatedFees)}{maxFees !== estimatedFees && <small> · max {compactAmount(maxFees)}</small>}</dd></div>
            {totals.tokenChanges.map((change) => (
              <div key={change.token}><dt>Net token change</dt><dd>{compactAmount(formatTokenChange(change))}</dd></div>
            ))}
            <div className="tx-total"><dt>{BigInt(totals.nativeChange) < 0n ? 'Estimated total' : 'Net ETH change'}</dt><dd>{compactAmount(nativeChange.replace(/^-/, ''))}</dd></div>
          </dl>
        )}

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
          {simulation.simulation.intentChecks && simulation.simulation.intentChecks.length > 0 && (
            simulation.simulation.intentChecks.every((check) => check.passed)
              ? <p className="tx-intent-note">{simulation.simulation.intentChecks.length} intent tests passed: checked that the deployed contract is in accordance with what you asked for.</p>
              : <p className="warn">{simulation.simulation.intentChecks.filter((c) => c.passed).length} of {simulation.simulation.intentChecks.length} intent tests passed. The deployed contract is NOT in accordance with what you asked for: {simulation.simulation.intentChecks.filter((c) => !c.passed).map((c) => c.id).join(', ')}.</p>
          )}
          {balanceIncomplete && (
            <details className="notice warn review-warnings">
              <summary>Balance verification incomplete</summary>
              {balanceDetails.length > 0
                ? <ul>{balanceDetails.map((code) => <li key={code}>{noticeText(code)}</li>)}</ul>
                : <p>{noticeText('balance_changes_unexplained')}</p>}
            </details>
          )}
          {contractNotices.map((code) => (
            <p key={code} className="tx-contract-notice"><Info size={16} aria-hidden />{noticeText(code)}</p>
          ))}
          {notices.size > 0 && <ul className="notice warn excluded-steps">
            {[...notices].map((code) => <li key={code}>{noticeText(code)}</li>)}
          </ul>}
          {intentionalContractNotice && <p className="notice muted">This request calls a smart contract.</p>}
          {expectedSwapNotices && <p className="notice muted">This uses a known contract (like a Uniswap swap). The token you receive is expected; your wallet shows the full details before you confirm.</p>}
        </>
      )}

      {!!ticket.warnings?.length && <ul className="notice warn">{ticket.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      {ticket.executionMode === 'autopay' && !final && <Notice>Autopay is paying this from your vault, within its on-chain limits.</Notice>}

      {ticket.reasonCode && <Notice tone={ticket.status === 'succeeded' ? undefined : 'warn'}>{reasonText(ticket.reasonCode)}</Notice>}
      {update.notice && <Notice tone="warn">{reasonText(update.notice.code)}</Notice>}
      {canAct && progress && <Notice>{progressText(progress)}</Notice>}
      {canAct && outcome && <OutcomeNotice outcome={outcome} />}
      {reconcileMessage && <Notice>{reconcileMessage}</Notice>}
      {releaseConfirmation && (
        <div className="card" role="alert">
          <p>Check wallet activity for step {releaseConfirmation.stepIndex} before releasing it. A transaction may still confirm after the lock is released, so sending again could duplicate the payment.</p>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => setReleaseConfirmation(undefined)}>Keep request locked</button>
            <button type="button" disabled={busy} onClick={() => void releaseAttemptFor(
              releaseConfirmation.ticketId, releaseConfirmation.stepIndex, releaseConfirmation.attemptId,
              releaseConfirmation.walletRejected, releaseConfirmation.isBlockingClaim,
            )}>I checked wallet activity; release</button>
          </div>
        </div>
      )}

      {canAct && outcome?.outcome === 'refused' && outcome.code === 'wallet_request_pending' && outcome.blockingClaim && (() => {
        const claim = outcome.blockingClaim;
        const validBlockingHash = /^0x[0-9a-fA-F]{64}$/.test(blockingHash.trim());
        return (
          <div className="card">
            <p>
              Blocked by step {claim.stepIndex} of request <code>{shortAddress(claim.ticketId)}</code> ({claim.status}).
            </p>
            <div className="tx-actions">
              <button type="button" disabled={busy} onClick={() => void reconcileAttemptFor(claim.ticketId, claim.stepIndex, claim.attemptId, true)}>
                Check wallet &amp; chain
              </button>
              <button type="button" disabled={busy} onClick={() => requestReleaseFor(claim.ticketId, claim.stepIndex, claim.attemptId, false, true, claim.status)}>
                Release stale request
              </button>
              <button type="button" className="text-button" onClick={() => navigateToTicket(claim.ticketId, parseCurrentRoute().view === 'chat' ? (parseCurrentRoute() as { chatId?: string }).chatId : undefined)}>
                Open blocking request
              </button>
            </div>
            <form onSubmit={(event) => { event.preventDefault(); void recoverBlockingHash(claim.ticketId, claim.stepIndex, claim.attemptId); }}>
              <label htmlFor="blocking-recovery-hash">Or paste transaction hash from wallet activity</label>
              <input id="blocking-recovery-hash" value={blockingHash} onChange={(event) => setBlockingHash(event.target.value)}
                placeholder="0x…" autoComplete="off" spellCheck={false} disabled={busy} />
              <button type="submit" disabled={busy || !validBlockingHash}>Report blocking hash</button>
            </form>
          </div>
        );
      })()}

      {canWalletSign && signingStep?.attemptId && progress?.phase !== 'waiting_for_wallet' && (
        <div className="card">
          <div className="tx-actions">
            <button type="button" disabled={busy} onClick={() => void reconcileAttemptFor(ticket.id, signingStep.stepIndex, signingStep.attemptId!, false)}>
              Check on-chain
            </button>
            <button type="button" disabled={busy} onClick={() => requestReleaseFor(ticket.id, signingStep.stepIndex, signingStep.attemptId!, false, false, 'signing')}>
              Release &amp; retry
            </button>
            <button type="button" disabled={busy} onClick={() => requestReleaseFor(ticket.id, signingStep.stepIndex, signingStep.attemptId!, true, false, 'signing')}>
              Cancel step
            </button>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); void recover(); }}>
            <label htmlFor="recovery-hash">Transaction hash from wallet activity</label>
            <input id="recovery-hash" value={recoveryHash} onChange={(event) => setRecoveryHash(event.target.value)}
              placeholder="0x…" autoComplete="off" spellCheck={false} disabled={busy} />
            <button type="submit" disabled={busy || !validRecoveryHash}>Report transaction hash</button>
          </form>
        </div>
      )}

      {canWalletSign && canAct && (
        <p className="tx-note"><Info size={16} aria-hidden /> Confirming in your wallet submits this transaction to the network. Network fees may change.</p>
      )}
      {canAct && (
        <div className="tx-actions">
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

      <div className="tx-progress">
        <h2>Transaction progress</h2>
        <p className="muted">{steps.filter((step) => step.status === 'confirmed').length} confirmed · {steps.filter((step) => step.status === 'submitted').length} pending · {steps.filter((step) => step.status === 'skipped').length} skipped</p>
        <TransactionSteps ticket={ticket} records={steps}
          waitingForWalletStep={busy && progress?.phase === 'waiting_for_wallet' ? progress.stepIndex : undefined} />
      </div>

      {variant === 'card' && (
        <button type="button" className="text-button tx-open-review" onClick={() => navigateToTicket(ticket.id, parseCurrentRoute().view === "chat" ? (parseCurrentRoute() as { chatId?: string }).chatId : undefined)}>
          Open full review
        </button>
      )}

      {variant === 'page' && <details className="card muted">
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
      </details>}
    </section>
  );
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
    case 'wallet_invocation_failed':
      return <Notice tone="warn">Wallet request could not be sent for step {outcome.stepIndex}. The reservation was released; check your wallet connection or network and try again.</Notice>;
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

/** The big line at the top of the card: what this request does, its amount and counterparty. */
export function heroFor(description: RequestDescription | undefined, count: number, nativeChange: string | undefined):
  { verb: string; amount: string; to?: string; toLabel?: string; toRow?: string } {
  if (!description) {
    return { verb: `${count} transactions`, amount: nativeChange ? compactAmount(nativeChange.replace(/^-/, '')) : '' };
  }
  switch (description.kind) {
    case 'native_transfer':
      return { verb: 'Sending', amount: compactAmount(description.amount), to: description.to };
    case 'token_transfer':
    case 'token_transfer_from':
      return { verb: 'Sending', amount: `${compactAmount(description.amount)} ${description.symbol ?? 'tokens'}`, to: description.to };
    case 'token_swap':
      return { verb: 'Swapping', amount: `${compactAmount(description.amount)} ${description.inputSymbol ?? 'tokens'}`,
        to: description.to, toLabel: `For at least ${compactAmount(description.minimumOutput)} ${description.outputSymbol ?? 'tokens'} via`, toRow: 'Router' };
    case 'token_approval':
      return { verb: 'Approving', amount: description.unlimited ? `Unlimited ${description.symbol ?? 'tokens'}` : `${compactAmount(description.amount)} ${description.symbol ?? 'tokens'}`,
        to: description.spender, toLabel: 'For', toRow: 'Spender' };
    case 'weth_deposit':
      return { verb: 'Wrapping', amount: compactAmount(description.amount) };
    case 'weth_withdraw':
      return { verb: 'Unwrapping', amount: compactAmount(description.amount) };
    case 'contract_call':
      return { verb: 'Contract call', amount: compactAmount(description.amount), to: description.to, toRow: 'Contract' };
    case 'contract_deploy':
      return { verb: 'Deploying a contract', amount: compactAmount(description.amount), to: description.creates, toLabel: 'At', toRow: 'New contract' };
  }
}
