import { autopayRepository } from '../autopay/autopay.repository.js';
import { getReferenceOrigin, recordReferenceOrigins } from '../repositories/reference-origins.repository.js';
import { enforceWorkflowLimits } from './workflow-limits.js';
import { createHash, randomUUID } from 'node:crypto';
import { execute, query, queryOne, transaction } from '../db/index.js';
import { getConfig } from '../config/env.js';
import type { ChatHost } from '../chat/agent-runtime.js';
import { createExecutionTicket, getExecutionTicket } from '../repositories/execution-tickets/index.js';
import { getSimulationResult, type OrchestratorRunRecord } from '../repositories/orchestrator-runs/index.js';
import { hashExecutionIntent, parseExecutionIntent, selectExecutionSteps } from '../domain/execution-intent.js';
import { intentToTransactionRequests } from '../domain/transaction-request.js';
import type { OrchestratorRun } from '../orchestrator/index.js';
import { ReviewWorkflowError, referencesIn, type AttemptSnapshot, type IntentReview, type ReferenceOrigin, type TransactionWorkflow } from './intent-review.js';

interface Row {
  id: string; task_id: string; user_id: string; session_id: string; wallet_address: string; chain_id: number;
  attempt_number: number; correction_count: number; status: string; snapshot_json: string;
  simulation_id: string | null; review_json: string | null; policy_fingerprint: string;
}

const fail = (code: string, message: string): never => { throw new ReviewWorkflowError(code, message); };

/** One invocation's trusted host binding; the database is authoritative for approval and publication. */
export function createReviewedExecution(host: ChatHost, taskId: string, options: { ttlMs?: number; now?: () => number; rootRunId?: string } = {}): TransactionWorkflow {
  const now = options.now ?? Date.now;
  const wallet = host.walletAddress?.toLowerCase();
  const context = { userId: host.userId, sessionId: host.chatSessionId, walletId: wallet ?? '', source: 'USER' };
  const latest = () => queryOne<Row>('SELECT * FROM transaction_attempts WHERE task_id = ? ORDER BY attempt_number DESC LIMIT 1', [taskId]);
  const fingerprint = () => createHash('sha256').update(JSON.stringify({
    policies: query('SELECT wallet_address, policy_json FROM user_policy_configs WHERE user_id = ? ORDER BY wallet_address', [host.userId]),
    blocked: query('SELECT * FROM phonebook_blocked WHERE user_id = ? ORDER BY wallet_id, blocked_address', [host.userId]),
  })).digest('hex');
  const owned = (id: string): Row => {
    const row = latest();
    if (!row || row.id !== id || row.user_id !== host.userId || row.session_id !== host.chatSessionId
      || row.wallet_address !== wallet || row.chain_id !== host.walletChainId) return fail('ATTEMPT_NOT_CURRENT', 'This is not the current attempt for this task and wallet.');
    return row;
  };
  // Autopay requests pay from the user's own vault (the account the reference gate swapped in); all others from the
  // connected wallet.
  const payingAccount = (): string | undefined => host.executionMode === 'autopay' && host.autopaySessionRef
    ? autopayRepository.vaultById(host.autopaySessionRef)?.vaultAddress ?? undefined
    : wallet;
  const saved = (row: Row): OrchestratorRunRecord => {
    const record = row.simulation_id ? getSimulationResult(row.simulation_id) : undefined;
    if (!record || !record.intent || record.userId !== host.userId || record.sessionId !== host.chatSessionId
      || record.final.autopay?.sessionId !== (host.executionMode === 'autopay' ? host.autopaySessionRef : undefined)
      || record.intent?.account.address.toLowerCase() !== payingAccount() || record.intent.chainId !== host.walletChainId) {
      return fail('SIMULATION_NOT_FOUND', 'The current attempt has no matching stored simulation.');
    }
    return record;
  };
  return {
    begin(snapshot) {
      if (!wallet || host.walletChainId === undefined) return fail('CONNECTED_WALLET_REQUIRED', 'Connect your wallet before preparing transactions.');
      return transaction(() => {
        const previous = latest();
        if (previous && (previous.user_id !== host.userId || previous.session_id !== host.chatSessionId)) return fail('ATTEMPT_NOT_CURRENT', 'Task owner mismatch.');
        if (previous?.status === 'published') return fail('ALREADY_PUBLISHED', 'This task already has an execution ticket.');
        const corrections = (previous?.correction_count ?? 0) + (previous?.status === 'rebuild_required' ? 1 : 0);
        if (corrections > 3) return fail('CORRECTIONS_EXHAUSTED', 'The request could not be constructed correctly after three corrections.');
        if (previous) execute("UPDATE transaction_attempts SET status = 'superseded', updated_at = ? WHERE id = ?", [now(), previous.id]);
        const id = randomUUID();
        execute(`INSERT INTO transaction_attempts
          (id, task_id, user_id, session_id, wallet_address, chain_id, attempt_number, correction_count, status, snapshot_json, policy_fingerprint, created_at, updated_at, root_run_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'simulating', ?, ?, ?, ?, ?)`,
        [id, taskId, host.userId, host.chatSessionId, wallet, host.walletChainId, (previous?.attempt_number ?? 0) + 1,
          corrections, JSON.stringify(snapshot), fingerprint(), now(), now(), options.rootRunId ?? null]);
        return id;
      });
    },
    simulated(id, simulationId) {
      const row = owned(id);
      if (row.status !== 'simulating') return fail('INVALID_ATTEMPT_STATE', 'This attempt is not waiting for simulation.');
      const record = saved({ ...row, simulation_id: simulationId });
      const snapshot = JSON.parse(row.snapshot_json) as AttemptSnapshot;
      if (hashExecutionIntent(parseExecutionIntent({ ...record.intent, steps: snapshot.items.map((item) => item.transaction) })) !== hashExecutionIntent(record.intent!)) {
        return fail('SIMULATION_MISMATCH', 'The stored simulation does not describe the queued transactions.');
      }
      execute("UPDATE transaction_attempts SET simulation_id = ?, status = 'reviewing', updated_at = ? WHERE id = ?", [simulationId, now(), id]);
      return record;
    },
    reviewed(id, decision) {
      const row = owned(id);
      if (row.status !== 'reviewing') return fail('INVALID_ATTEMPT_STATE', 'This attempt is not awaiting review.');
      const status = decision.decision === 'approve' ? decision.mode === 'dry_run' ? 'dry_run' : 'approved' : decision.decision;
      execute('UPDATE transaction_attempts SET status = ?, review_json = ?, updated_at = ? WHERE id = ?', [status, JSON.stringify(decision), now(), id]);
    },
    execute(id) {
      return transaction(() => {
        const row = owned(id);
        const record = saved(row);
        if (row.status === 'published') {
          const ticket = getExecutionTicket(record.id, now());
          if (!ticket) return fail('TICKET_NOT_FOUND', 'The published ticket is unavailable.');
          return { status: 'awaiting_signature', ticketId: ticket.id, droppedSteps: record.result.status === 'awaiting_signature' ? record.result.droppedSteps : [] };
        }
        const review = row.review_json ? JSON.parse(row.review_json) as IntentReview : undefined;
        if (row.status !== 'approved' || review?.decision !== 'approve' || review.mode !== 'send') return fail('REVIEW_REQUIRED', 'Execution requires an approved send request.');
        const ttlMs = options.ttlMs ?? getConfig().execution.ticketTtlMs;
        const remaining = record.createdAt + ttlMs - now();
        if (remaining <= 0 || row.policy_fingerprint !== fingerprint()) return fail('REVIEW_EXPIRED', 'Simulation or policy context changed. Run simulation and review again.');
        const handoff = record.final.handoff;
        if (record.result.status !== 'awaiting_signature' || !handoff) return fail('NO_EXECUTABLE_TRANSACTIONS', 'The current simulation has no eligible executable batch.');
        const snapshot = JSON.parse(row.snapshot_json) as AttemptSnapshot;
        const candidate = parseExecutionIntent({ ...record.intent, steps: selectExecutionSteps(snapshot.items.map((item) => item.transaction), handoff.plan.keptSteps) });
        if (hashExecutionIntent(candidate) !== handoff.intentHash || record.intentHash !== handoff.intentHash
          || JSON.stringify(intentToTransactionRequests(candidate)) !== JSON.stringify(handoff.transactionRequests)) {
          return fail('SIMULATION_MISMATCH', 'The approved transaction snapshot no longer matches the execution batch.');
        }
        if (options.rootRunId) enforceWorkflowLimits(options.rootRunId, host, candidate, record.final.simulation?.total.maxGasCost ?? '0');
        // The simulation is already stored. Publishing creates its ticket only, without preparing it again.
        createExecutionTicket({ run: { result: record.result, hostOnly: record.final } as OrchestratorRun, context, ttlMs: remaining, now: now() });
        execute("UPDATE transaction_attempts SET status = 'published', updated_at = ? WHERE id = ?", [now(), id]);
        return { status: 'awaiting_signature', ticketId: record.id, droppedSteps: record.result.droppedSteps };
      });
    },
    abandon(id) {
      execute("UPDATE transaction_attempts SET status = 'abandoned', updated_at = ? WHERE id = ? AND task_id = ? AND user_id = ? AND session_id = ? AND status IN ('simulating', 'reviewing', 'approved')",
        [now(), id, taskId, host.userId, host.chatSessionId]);
    },
    recordOrigins(origins) {
      recordReferenceOrigins({ userId: host.userId, chatSessionId: host.chatSessionId }, origins);
    },
    origins(refs) {
      const result: ReferenceOrigin[] = [];
      const pending = [...new Set(refs)];
      const seen = new Set<string>();
      while (pending.length) {
        const ref = pending.shift()!;
        if (seen.has(ref)) continue;
        seen.add(ref);
        const origin = getReferenceOrigin({ userId: host.userId, chatSessionId: host.chatSessionId }, ref);
        if (!origin) continue;
        result.push(origin);
        pending.push(...referencesIn(origin.input));
      }
      return result;
    },
  };
}
