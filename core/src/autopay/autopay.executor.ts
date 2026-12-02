// autopay.executor.ts
// Runs explicitly opted-in checked tickets without a wallet prompt, with their authorized live autopay wallet, and only while the
// user's session token is armed (it came with the user's own message; see autopay.arming.ts).
//
// Same path as the browser wallet (per step: claim → authorize → sign → submit → verify on chain), plus:
//   - the ticket's owner, chain and account must be the autopay wallet's own, and the ticket newer than the arming;
//   - every step within the per-transaction limit, the whole ticket within the remaining budget (value + gas);
//   - the claim advances the session nonce compare-and-set and reserves the budget in the append-only ledger;
//   - each mined step is charged at what it actually cost (value + gas used × effective price) and unsent steps are
//     released, so spent_wei always equals the ledger;
//   - a result report (attempted, simulated, actual, reason) is written for the owner after every ticket.

import { isTerminal, type ExecutionTicket } from '../domain/execution-ticket.js';
import type { ExecutionService, ExecutionTicketStore } from '../execution/index.js';
import type { Logger } from '../logger/logger.js';
import type { HostContext } from '../orchestrator/index.js';
import type { AutopayArming } from './autopay.arming.js';
import type { AutopayKeystore } from './autopay.keystore.js';
import { finish, initialReport, withStep, type AutopayReport } from './autopay.report.js';
import type { AutopayRepository, AutopaySessionRow, AutopayWalletRow } from './autopay.repository.js';

export interface AutopayExecutorDeps {
  readonly service: Pick<
    ExecutionService,
    'claimStep' | 'authorizeWallet' | 'releaseClaim' | 'submitStep' | 'verifyStep' | 'reject' | 'getTicket'
  >;
  readonly store: Pick<ExecutionTicketStore, 'get' | 'listSteps'>;
  readonly keystore: AutopayKeystore;
  readonly repository: AutopayRepository;
  readonly arming: AutopayArming;
  /** Reserved per step for gas when the request fixes no gas/fees. */
  readonly gasReserveWei: bigint;
  readonly pollIntervalMs: number;
  readonly stepTimeoutMs: number;
  /** How often a sent step is checked on chain. Default 1500 ms. */
  readonly verifyIntervalMs?: number;
  readonly logger?: Logger;
  readonly now?: () => number;
  /** Ticket ids to consider; defaults to the database query. Tests override it. */
  readonly candidates?: (limit: number) => string[];
}

type StepOutcome = 'confirmed' | 'failed' | 'timeout';

export class AutopayExecutor {
  readonly #d: AutopayExecutorDeps;
  readonly #now: () => number;
  readonly #log: Logger | undefined;
  readonly #busyWallets = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(deps: AutopayExecutorDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
    this.#log = deps.logger?.child({ module: 'autopay' });
  }

  start(): void {
    if (this.#timer) return;
    this.#recover();
    this.#timer = setInterval(() => void this.tick(), this.#d.pollIntervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One pass. Resolves when every ticket started in this pass has finished (tests await it). */
  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    const runs: Promise<void>[] = [];
    try {
      for (const ticketId of (this.#d.candidates ?? ((n) => this.#d.repository.listCandidateTicketIds(n)))(20)) {
        const ticket = this.#d.store.get(ticketId, this.#now());
        if (!ticket || ticket.status !== 'awaiting_approval' || ticket.executionMode !== 'autopay' || !ticket.autopaySessionRef) continue;
        const wallet = this.#d.repository.walletByAddress(ticket.account.address);
        if (!wallet || this.#busyWallets.has(wallet.id)) continue;
        this.#busyWallets.add(wallet.id);
        runs.push(this.#run(ticket, wallet)
          .catch((error: unknown) => this.#log?.error({ ticketId, code: codeOf(error) }, 'autopay run failed'))
          .finally(() => this.#busyWallets.delete(wallet.id)));
      }
    } catch (error) {
      this.#log?.error({ code: codeOf(error) }, 'autopay tick failed');
    } finally {
      this.#ticking = false;
    }
    await Promise.all(runs);
  }

  async #run(ticket: ExecutionTicket, wallet: AutopayWalletRow): Promise<void> {
    const { repository, keystore, service, arming } = this.#d;
    const ticketId = ticket.id;
    let report = initialReport(ticket, this.#now());
    const context: HostContext = { userId: ticket.userId, walletId: wallet.address, sessionId: ticket.sessionId, source: 'AUTOPAY' };

    const refusal = refusalOf(ticket, wallet);
    if (refusal) return this.#decline(ticket, wallet, report, refusal, null, context);

    const session = repository.liveSession(wallet.id, this.#now());
    if (!session || session.id !== ticket.autopaySessionRef) return; // Never switch a ticket to another session or the user's wallet.
    const tokenRaw = arming.tokenFor(wallet.userId, session.id, ticket.createdAt);
    if (!tokenRaw) return; // The signer is not armed; keep the ticket paused without opening a user-wallet prompt.

    try {
      // Budget: per step within the per-transaction limit; the whole ticket within what is left.
      const reservations: { stepIndex: number; amountWei: bigint }[] = [];
      for (const request of ticket.transactionRequests) {
        const value = BigInt(request.value);
        if (value > session.maxTxWei) return this.#decline(ticket, wallet, report, 'autopay_over_tx_limit', request.stepIndex, context);
        const gas = request.gas !== undefined && request.maxFeePerGas !== undefined
          ? BigInt(request.gas) * BigInt(request.maxFeePerGas)
          : this.#d.gasReserveWei;
        reservations.push({ stepIndex: request.stepIndex, amountWei: value + gas });
      }

      const counter = session.nonceCounter + 1;
      const authMac = keystore.mintAuthorization({
        tokenRaw, sessionId: session.id, ticketId, intentHash: ticket.intentHash, counter, chainId: wallet.chainId, from: wallet.address,
      });
      const claim = repository.claimExecution({
        ticketId, sessionId: session.id, userId: wallet.userId, expectedCounter: session.nonceCounter, authMac, reservations, now: this.#now(),
      });
      if (claim === 'budget_exceeded') return this.#decline(ticket, wallet, report, 'autopay_budget_exceeded', null, context);
      if (claim !== 'claimed') return;
      this.#audit(wallet, 'claimed', ticketId);
      this.#save(report, wallet);

      let sentAny = false;
      for (const request of ticket.transactionRequests) {
        const step = request.stepIndex;
        if (!repository.moveExecution(ticketId, ['claimed', 'sent'], 'sending', this.#now())) {
          return this.#end(ticket, wallet, session, report, { status: 'failed', failure: { stepIndex: step, reasonCode: 'autopay_state_changed' } }, sentAny, context);
        }
        // This branch's ticket flow: claim the step, authorize it, then report the hash with the same attempt id.
        const claimed = service.claimStep(ticketId, { stepIndex: step }, context);
        const attemptId = claimed.ok ? claimed.steps.find((s) => s.stepIndex === step)?.attemptId ?? undefined : undefined;
        if (!claimed.ok || !attemptId) {
          repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
          const code = claimed.ok ? 'autopay_state_changed' : `autopay_${claimed.code}`;
          return this.#end(ticket, wallet, session, report, { status: 'failed', failure: { stepIndex: step, reasonCode: code } }, sentAny, context);
        }
        const authorized = service.authorizeWallet(ticketId, { stepIndex: step, attemptId }, context);
        if (!authorized.ok) {
          service.releaseClaim(ticketId, { stepIndex: step, attemptId }, context);
          repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
          return this.#end(ticket, wallet, session, report, { status: 'failed', failure: { stepIndex: step, reasonCode: `autopay_${authorized.code}` } }, sentAny, context);
        }
        let txHash: `0x${string}`;
        try {
          txHash = await keystore.sendStep({ ticketId, intentHash: ticket.intentHash, wallet, request, tokenRaw });
        } catch (error) {
          // Not signed, or refused by the node: nothing for this step is on chain. Release the claim so #end can reject with the actual reasonCode.
          this.#log?.error({ ticketId, stepIndex: step, err: error }, 'autopay sendStep failed');
          service.releaseClaim(ticketId, { stepIndex: step, attemptId }, context);
          repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
          return this.#end(ticket, wallet, session, report, { status: 'failed', failure: { stepIndex: step, reasonCode: `autopay_${codeOf(error)}` } }, sentAny, context);
        }
        sentAny = true;
        repository.moveExecution(ticketId, ['sending'], 'sent', this.#now());
        report = withStep(report, step, {
          actual: { status: 'pending', txHash, blockNumber: null, gasUsed: null, effectiveGasPriceWei: null, gasCostWei: null, chargedWei: null },
        });
        this.#save(report, wallet);

        const submitted = service.submitStep(ticketId, { stepIndex: step, txHash, attemptId }, context);
        const settled: StepOutcome = submitted.ok ? await this.#waitForStep(ticketId, step) : 'failed';
        report = await this.#charge(report, session, ticketId, step, request.value, txHash, wallet.chainId);
        if (settled !== 'confirmed') {
          const code = this.#stepFailureCode(ticketId, step, settled, submitted.ok ? undefined : submitted.code);
          return this.#end(ticket, wallet, session, report, { status: 'failed', failure: { stepIndex: step, reasonCode: code } }, true, context);
        }
        report = withStep(report, step, { outcome: 'succeeded' });
      }
      repository.moveExecution(ticketId, ['sent'], 'succeeded', this.#now());
      return this.#end(ticket, wallet, session, report, { status: 'succeeded' }, true, context);
    } finally {
      tokenRaw.fill(0);
    }
  }

  /** Reads the receipt and charges the step at its actual cost (or keeps the reservation if it can't be read). */
  async #charge(
    report: AutopayReport, session: AutopaySessionRow, ticketId: string, step: number, valueWei: string, txHash: `0x${string}`, chainId: number,
  ): Promise<AutopayReport> {
    const receipt = await this.#d.keystore.receipt(chainId, txHash);
    if (!receipt) return report;
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    const reverted = receipt.status !== 'success';
    // A reverted transaction moves no value; only its gas is spent.
    const charged = (reverted ? 0n : BigInt(valueWei)) + gasCost;
    this.#d.repository.settleStep({ sessionId: session.id, ticketId, stepIndex: step, actualWei: charged, txHash: receipt.transactionHash, now: this.#now() });
    return withStep(report, step, {
      actual: {
        status: reverted ? 'reverted' : 'confirmed',
        txHash: receipt.transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(),
        effectiveGasPriceWei: receipt.effectiveGasPrice.toString(),
        gasCostWei: gasCost.toString(),
        chargedWei: charged.toString(),
      },
    });
  }

  #stepFailureCode(ticketId: string, step: number, settled: StepOutcome, submitCode?: string): string {
    if (submitCode) return `autopay_${submitCode}`;
    if (settled === 'timeout') return 'autopay_step_timeout';
    const record = this.#d.store.listSteps(ticketId).find((s) => s.stepIndex === step);
    return record?.reasonCode ?? this.#d.store.get(ticketId, this.#now())?.reasonCode ?? 'autopay_step_failed';
  }

  /** Over a limit or not ours: nothing is claimed; the ticket is refused with a report saying why. */
  #decline(ticket: ExecutionTicket, wallet: AutopayWalletRow, report: AutopayReport, code: string, stepIndex: number | null, context: HostContext): void {
    this.#log?.info({ ticketId: ticket.id, code }, 'autopay declined a ticket');
    this.#audit(wallet, code, ticket.id);
    const session = this.#d.repository.liveSession(wallet.id, this.#now());
    this.#save(finish(report, { status: 'declined', failure: { stepIndex, reasonCode: code } }, budgetOf(session), this.#now()), wallet);
    // Not ours to refuse when the ticket belongs to someone else: leave it alone.
    if (code !== 'autopay_owner_mismatch') this.#d.service.reject(ticket.id, { reasonCode: code }, context);
  }

  #end(
    ticket: ExecutionTicket, wallet: AutopayWalletRow, session: AutopaySessionRow, report: AutopayReport,
    outcome: { status: 'succeeded' | 'failed'; failure?: { stepIndex: number | null; reasonCode: string } }, sentAny: boolean, context: HostContext,
  ): void {
    const { repository, service } = this.#d;
    // Give back every step that never reached the chain.
    const unsent = report.steps.filter((s) => s.actual === null).map((s) => s.stepIndex);
    repository.releaseSteps({ sessionId: session.id, ticketId: ticket.id, stepIndexes: unsent, now: this.#now() });
    if (outcome.status === 'failed') {
      repository.moveExecution(ticket.id, ['claimed', 'sending', 'sent'], 'failed', this.#now(), outcome.failure?.reasonCode);
      // Something on chain is never rejected over: the StepWatcher settles the ticket.
      if (!sentAny) service.reject(ticket.id, { reasonCode: outcome.failure?.reasonCode ?? 'autopay_failed' }, context);
    }
    const final = finish(report, outcome, budgetOf(repository.sessionById(session.id)), this.#now());
    this.#save(final, wallet);
    this.#audit(wallet, outcome.status === 'succeeded' ? 'succeeded' : outcome.failure?.reasonCode ?? 'failed', ticket.id);
  }

  #save(report: AutopayReport, wallet: AutopayWalletRow): void {
    this.#d.repository.saveResult({ report, userId: wallet.userId, walletId: wallet.id, now: this.#now() });
  }

  #audit(wallet: AutopayWalletRow, outcome: string, ticketId: string): void {
    this.#d.repository.audit({ userId: wallet.userId, walletId: wallet.id, action: 'execute', outcome, detail: ticketId, now: this.#now() });
  }

  /**
   * Reconcile this exact item; the background watcher may already have settled it. Confirmation counts are not an item cursor.
   */
  async #waitForStep(ticketId: string, stepIndex: number): Promise<StepOutcome> {
    const deadline = this.#now() + this.#d.stepTimeoutMs;
    const interval = this.#d.verifyIntervalMs ?? 1_500;
    for (;;) {
      let result;
      try {
        result = await this.#d.service.verifyStep({ ticketId, stepIndex });
      } catch {
        result = { outcome: 'waiting' as const };
      }
      const step = this.#d.store.listSteps(ticketId).find((item) => item.stepIndex === stepIndex);
      if (step?.status === 'confirmed') return 'confirmed';
      if (step && ['reverted', 'mismatch', 'skipped', 'failed'].includes(step.status)) return 'failed';
      if (result.outcome === 'released') return 'failed';
      const latest = this.#d.store.get(ticketId, this.#now());
      if (latest && isTerminal(latest.status)) return 'failed';
      if (this.#now() >= deadline) return 'timeout';
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  /** After a restart nothing is ever re-sent; the held tokens are gone anyway. */
  #recover(): void {
    const { repository, service } = this.#d;
    for (const ticketId of repository.listUnfinishedExecutions()) {
      const execution = repository.getExecution(ticketId);
      const ticket = this.#d.store.get(ticketId, this.#now());
      if (!execution) continue;
      const nothingSent = execution.status === 'claimed';
      repository.moveExecution(ticketId, ['claimed', 'sending', 'sent'], 'failed', this.#now(), 'autopay_interrupted');
      if (ticket) {
        if (nothingSent) {
          repository.releaseSteps({ sessionId: execution.sessionId, ticketId, stepIndexes: ticket.transactionRequests.map((r) => r.stepIndex), now: this.#now() });
          service.reject(ticketId, { reasonCode: 'autopay_interrupted' }, {
            userId: ticket.userId, walletId: ticket.account.address, sessionId: ticket.sessionId, source: 'AUTOPAY',
          });
        }
        const wallet = repository.walletByAddress(ticket.account.address);
        const previous = wallet ? repository.getResult(wallet.userId, ticketId) : undefined;
        if (wallet && previous) {
          this.#save(finish(previous, { status: 'failed', failure: { stepIndex: null, reasonCode: 'autopay_interrupted' } },
            budgetOf(repository.sessionById(execution.sessionId)), this.#now()), wallet);
        }
      }
      this.#log?.warn({ ticketId, status: execution.status }, 'autopay execution interrupted by restart');
    }
  }
}

function refusalOf(ticket: ExecutionTicket, wallet: AutopayWalletRow): string | undefined {
  if (wallet.archivedAt !== null) return 'autopay_wallet_archived';
  if (ticket.userId !== wallet.userId) return 'autopay_owner_mismatch';
  if (ticket.chainId !== wallet.chainId) return 'autopay_chain_mismatch';
  if (ticket.account.type !== 'eoa') return 'autopay_account_type';
  if (ticket.account.address.toLowerCase() !== wallet.address) return 'autopay_account_mismatch';
  if (ticket.simulatedBlock === null) return 'autopay_not_simulated';
  for (const request of ticket.transactionRequests) {
    if (request.from.toLowerCase() !== wallet.address || request.chainId !== wallet.chainId) return 'autopay_request_mismatch';
  }
  return undefined;
}

function budgetOf(session: AutopaySessionRow | undefined): AutopayReport['budget'] {
  if (!session) return null;
  const remaining = session.budgetWei - session.spentWei;
  return { budgetWei: session.budgetWei.toString(), spentWei: session.spentWei.toString(), remainingWei: (remaining < 0n ? 0n : remaining).toString() };
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code.toLowerCase() : 'error';
}
