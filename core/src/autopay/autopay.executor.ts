// autopay.executor.ts
// Runs opted-in, checked tickets that pay from the user's own AutopayVault, with no wallet prompt.
//
// Same path as the browser wallet (per step: claim → authorize → send → submit → verify on chain), except that the
// transaction sent is executor → vault.executeAutopay(token, to, amount, ticketRef). Before each step the request is
// re-checked (soft policy + the vault itself via eth_call), because the owner may have changed the rules since. The
// contract enforces the hard policy again when the transaction is mined; nothing here can exceed it.
//
// The ticket's own request (vault → recipient) is what the user saw and what was simulated; the verifier maps it to
// the executor transaction (see vault.calls.ts), so a mined transaction that differs in any way is a mismatch.

import { isTerminal, type ExecutionTicket } from '../domain/execution-ticket.js';
import type { ExecutionService, ExecutionTicketStore } from '../execution/index.js';
import type { Logger } from '../logger/logger.js';
import type { HostContext } from '../orchestrator/index.js';
import { checkEligibility, type EligibilityDeps } from './autopay.eligibility.js';
import type { AutopayKeystore } from './autopay.keystore.js';
import { finish, initialReport, withStep, type AutopayReport } from './autopay.report.js';
import type { AutopayRepository, AutopayVaultRow } from './autopay.repository.js';
import { vaultTransactionFor } from './vault/vault.calls.js';

export interface AutopayExecutorDeps {
  readonly service: Pick<
    ExecutionService,
    'claimStep' | 'authorizeWallet' | 'releaseClaim' | 'submitStep' | 'verifyStep' | 'reject' | 'getTicket'
  >;
  readonly store: Pick<ExecutionTicketStore, 'get' | 'listSteps'>;
  readonly keystore: AutopayKeystore;
  readonly repository: AutopayRepository;
  readonly eligibility: EligibilityDeps;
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
  readonly #busyVaults = new Set<string>();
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
        const vault = this.#d.repository.vaultById(ticket.autopaySessionRef);
        if (!vault || this.#busyVaults.has(vault.id)) continue;
        this.#busyVaults.add(vault.id);
        runs.push(this.#run(ticket, vault)
          .catch((error: unknown) => this.#log?.error({ ticketId, code: codeOf(error) }, 'autopay run failed'))
          .finally(() => this.#busyVaults.delete(vault.id)));
      }
    } catch (error) {
      this.#log?.error({ code: codeOf(error) }, 'autopay tick failed');
    } finally {
      this.#ticking = false;
    }
    await Promise.all(runs);
  }

  async #run(ticket: ExecutionTicket, vault: AutopayVaultRow): Promise<void> {
    const { repository, keystore, service } = this.#d;
    const ticketId = ticket.id;
    let report = initialReport(ticket, this.#now());
    const context: HostContext = { userId: ticket.userId, walletId: vault.ownerAddress, sessionId: ticket.sessionId, source: 'AUTOPAY' };

    // Already claimed (running, or finished): never touch it again, not even to refuse it.
    if (repository.getExecution(ticketId)) return;

    const refusal = refusalOf(ticket, vault);
    if (refusal) return this.#decline(ticket, vault, report, refusal, null, context);

    // Whole-ticket check first, so a request that no longer fits is refused before anything is sent.
    const verdict = await checkEligibility(this.#d.eligibility, vault, ticket.transactionRequests);
    if (!verdict.ok) return this.#decline(ticket, vault, report, verdict.code, null, context);

    if (!repository.claimExecution({ ticketId, vaultId: vault.id, userId: vault.userId, now: this.#now() })) return;
    this.#audit(vault, 'claimed', ticketId);
    this.#save(report, vault);

    let sentAny = false;
    for (const request of ticket.transactionRequests) {
      const step = request.stepIndex;
      const tx = vaultTransactionFor(request, ticketId, vault.executorAddress);
      if (!tx) return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: 'autopay_not_a_transfer' } }, sentAny, context);
      if (sentAny) {
        // Re-ask the vault for this step alone: an earlier step changed its window and cooldowns.
        const again = await checkEligibility(this.#d.eligibility, vault, [request]);
        if (!again.ok) return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: again.code } }, sentAny, context);
      }
      if (!repository.moveExecution(ticketId, ['claimed', 'sent'], 'sending', this.#now())) {
        return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: 'autopay_state_changed' } }, sentAny, context);
      }
      const claimed = service.claimStep(ticketId, { stepIndex: step }, context);
      const attemptId = claimed.ok ? claimed.steps.find((s) => s.stepIndex === step)?.attemptId ?? undefined : undefined;
      if (!claimed.ok || !attemptId) {
        repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
        const code = claimed.ok ? 'autopay_state_changed' : `autopay_${claimed.code}`;
        return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: code } }, sentAny, context);
      }
      const authorized = service.authorizeWallet(ticketId, { stepIndex: step, attemptId }, context);
      if (!authorized.ok) {
        service.releaseClaim(ticketId, { stepIndex: step, attemptId }, context);
        repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
        return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: `autopay_${authorized.code}` } }, sentAny, context);
      }
      let txHash: `0x${string}`;
      try {
        txHash = await keystore.sendVaultCall(vault, tx);
      } catch (error) {
        this.#log?.error({ ticketId, stepIndex: step, code: codeOf(error) }, 'autopay send failed');
        service.releaseClaim(ticketId, { stepIndex: step, attemptId }, context);
        repository.moveExecution(ticketId, ['sending'], sentAny ? 'sent' : 'claimed', this.#now());
        return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: `autopay_${codeOf(error)}` } }, sentAny, context);
      }
      sentAny = true;
      repository.moveExecution(ticketId, ['sending'], 'sent', this.#now());
      report = withStep(report, step, {
        actual: { status: 'pending', txHash, blockNumber: null, gasUsed: null, effectiveGasPriceWei: null, gasCostWei: null, chargedWei: null },
      });
      this.#save(report, vault);

      const submitted = service.submitStep(ticketId, { stepIndex: step, txHash, attemptId }, context);
      const settled: StepOutcome = submitted.ok ? await this.#waitForStep(ticketId, step) : 'failed';
      report = await this.#receipt(report, step, txHash, vault.chainId);
      if (settled !== 'confirmed') {
        const code = this.#stepFailureCode(ticketId, step, settled, submitted.ok ? undefined : submitted.code);
        return this.#end(ticket, vault, report, { status: 'failed', failure: { stepIndex: step, reasonCode: code } }, true, context);
      }
      report = withStep(report, step, { outcome: 'succeeded' });
    }
    repository.moveExecution(ticketId, ['sent'], 'succeeded', this.#now());
    return this.#end(ticket, vault, report, { status: 'succeeded' }, true, context);
  }

  /** Reads the mined receipt for the report (gas paid by the executor). */
  async #receipt(report: AutopayReport, step: number, txHash: `0x${string}`, chainId: number): Promise<AutopayReport> {
    const receipt = await this.#d.keystore.receipt(chainId, txHash);
    if (!receipt) return report;
    const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
    return withStep(report, step, {
      actual: {
        status: receipt.status === 'success' ? 'confirmed' : 'reverted',
        txHash: receipt.transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(),
        effectiveGasPriceWei: receipt.effectiveGasPrice.toString(),
        gasCostWei: gasCost.toString(),
        chargedWei: gasCost.toString(),
      },
    });
  }

  #stepFailureCode(ticketId: string, step: number, settled: StepOutcome, submitCode?: string): string {
    if (submitCode) return `autopay_${submitCode}`;
    if (settled === 'timeout') return 'autopay_step_timeout';
    const record = this.#d.store.listSteps(ticketId).find((s) => s.stepIndex === step);
    return record?.reasonCode ?? this.#d.store.get(ticketId, this.#now())?.reasonCode ?? 'autopay_step_failed';
  }

  /** Not allowed or not ours: nothing is claimed; the ticket is refused with a report saying why. */
  #decline(ticket: ExecutionTicket, vault: AutopayVaultRow, report: AutopayReport, code: string, stepIndex: number | null, context: HostContext): void {
    this.#log?.info({ ticketId: ticket.id, code }, 'autopay declined a ticket');
    this.#audit(vault, code, ticket.id);
    this.#save(finish(report, { status: 'declined', failure: { stepIndex, reasonCode: code } }, null, this.#now()), vault);
    // Not ours to refuse when the ticket belongs to someone else: leave it alone.
    if (code !== 'autopay_owner_mismatch') this.#d.service.reject(ticket.id, { reasonCode: code }, context);
  }

  #end(
    ticket: ExecutionTicket, vault: AutopayVaultRow, report: AutopayReport,
    outcome: { status: 'succeeded' | 'failed'; failure?: { stepIndex: number | null; reasonCode: string } }, sentAny: boolean, context: HostContext,
  ): void {
    const { repository, service } = this.#d;
    if (outcome.status === 'failed') {
      repository.moveExecution(ticket.id, ['claimed', 'sending', 'sent'], 'failed', this.#now(), outcome.failure?.reasonCode);
      // Something on chain is never rejected over: the StepWatcher settles the ticket.
      if (!sentAny) service.reject(ticket.id, { reasonCode: outcome.failure?.reasonCode ?? 'autopay_failed' }, context);
    }
    this.#save(finish(report, outcome, null, this.#now()), vault);
    this.#audit(vault, outcome.status === 'succeeded' ? 'succeeded' : outcome.failure?.reasonCode ?? 'failed', ticket.id);
  }

  #save(report: AutopayReport, vault: AutopayVaultRow): void {
    this.#d.repository.saveResult({ report, userId: vault.userId, vaultId: vault.id, now: this.#now() });
  }

  #audit(vault: AutopayVaultRow, outcome: string, ticketId: string): void {
    this.#d.repository.audit({ userId: vault.userId, vaultId: vault.id, action: 'execute', outcome, detail: ticketId, now: this.#now() });
  }

  /** Reconcile this exact item; the background watcher may already have settled it. */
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

  /** After a restart nothing is ever re-sent. */
  #recover(): void {
    const { repository, service } = this.#d;
    for (const ticketId of repository.listUnfinishedExecutions()) {
      const execution = repository.getExecution(ticketId);
      const ticket = this.#d.store.get(ticketId, this.#now());
      if (!execution) continue;
      const nothingSent = execution.status === 'claimed';
      repository.moveExecution(ticketId, ['claimed', 'sending', 'sent'], 'failed', this.#now(), 'autopay_interrupted');
      if (ticket && nothingSent) {
        service.reject(ticketId, { reasonCode: 'autopay_interrupted' }, {
          userId: ticket.userId, walletId: ticket.account.address, sessionId: ticket.sessionId, source: 'AUTOPAY',
        });
      }
      const vault = repository.vaultById(execution.vaultId);
      const previous = vault ? repository.getResult(vault.userId, ticketId) : undefined;
      if (vault && previous) {
        this.#save(finish(previous, { status: 'failed', failure: { stepIndex: null, reasonCode: 'autopay_interrupted' } }, null, this.#now()), vault);
      }
      this.#log?.warn({ ticketId, status: execution.status }, 'autopay execution interrupted by restart');
    }
  }
}

function refusalOf(ticket: ExecutionTicket, vault: AutopayVaultRow): string | undefined {
  if (vault.status !== 'active' || !vault.vaultAddress) return 'autopay_not_set_up';
  if (ticket.userId !== vault.userId) return 'autopay_owner_mismatch';
  if (vault.paused) return 'autopay_paused';
  if (ticket.chainId !== vault.chainId) return 'autopay_chain_mismatch';
  if (ticket.account.address.toLowerCase() !== vault.vaultAddress) return 'autopay_account_mismatch';
  if (ticket.simulatedBlock === null) return 'autopay_not_simulated';
  for (const request of ticket.transactionRequests) {
    if (request.from.toLowerCase() !== vault.vaultAddress || request.chainId !== vault.chainId) return 'autopay_account_mismatch';
  }
  return undefined;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code.toLowerCase() : 'error';
}
