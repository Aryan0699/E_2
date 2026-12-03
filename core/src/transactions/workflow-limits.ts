import { autopayRepository, policyAddressFor } from '../autopay/autopay.repository.js';
import { query, queryOne } from '../db/index.js';
import { userPolicyStore } from '../repositories/user-policy.repository.js';
import { toPolicyTask } from '../orchestrator/adapters/policy-engine.adapter.js';
import { assetKey } from '../policy/policy.utils.js';
import type { ChatHost } from '../chat/agent-runtime.js';
import type { ExecutionIntent } from '../domain/execution-intent.js';
import { ReviewWorkflowError } from './intent-review.js';

/** Publication-time parent budget check, inside execute()'s write transaction. Splitting cannot reset a prompt limit. */
export function enforceWorkflowLimits(rootId: string, host: ChatHost, candidate: ExecutionIntent, maximumGasWei: string) {
  const root = queryOne<{ session_id: string; workflow_json: string | null }>('SELECT session_id, workflow_json FROM agent_runs WHERE id = ?', [rootId]);
  const state = root?.workflow_json ? JSON.parse(root.workflow_json) as { status: string; host: ChatHost } : undefined;
  if (!state || root?.session_id !== host.chatSessionId || state.host.userId !== host.userId || !['running', 'awaiting_execution'].includes(state.status)
    || (state.host.walletChainId !== candidate.chainId && !state.host.allowedChains?.some((chain) => chain.chainId === candidate.chainId))
    || ((state.host.executionMode ?? 'wallet') === 'wallet' && state.host.walletAddress?.toLowerCase() !== candidate.account.address.toLowerCase())
    || (state.host.executionMode ?? 'wallet') !== (host.executionMode ?? 'wallet')
    || state.host.autopaySessionRef !== host.autopaySessionRef) {
    throw new ReviewWorkflowError('WORKFLOW_NOT_CURRENT', 'The parent request is no longer active for this wallet context.');
  }
  // An Autopay vault account uses its owner's policy (the user's own wallet).
  const policy = userPolicyStore.get(host.userId, policyAddressFor(autopayRepository, host.userId, candidate.account.address));
  const limits = policy?.maximumPromptAmounts ?? [];
  const gasLimit = policy?.maximumGasCosts.find((l) => l.chainId === candidate.chainId);
  if (!limits.length && !gasLimit) return;
  const totals = new Map<string, bigint>();
  const add = (asset: string, amount: string) => {
    if (!/^(0|[1-9]\d*)$/.test(amount)) throw new ReviewWorkflowError('WORKFLOW_USAGE_UNAVAILABLE', 'Parent request spending evidence is unavailable.');
    const key = asset.toLowerCase(); totals.set(key, (totals.get(key) ?? 0n) + BigInt(amount));
  };
  for (let i = 1; i <= candidate.steps.length; i++) {
    const task = toPolicyTask(candidate, i);
    for (const spending of [task, ...(task.additionalSpending ?? [])]) add(assetKey(spending.asset), spending.amount);
  }
  const rows = query<{ status: string; value: string; token_spending_json: string | null; gas_maximum: string | null }>(`
    SELECT s.status, s.value, s.token_spending_json, json_extract(sim.final_json, '$.simulation.steps[' || (r.step_index - 1) || '].maxGasCost') AS gas_maximum
      FROM transaction_attempts a JOIN execution_trxn_reference r ON r.execution_id = a.simulation_id
      JOIN trxn_status s ON s.id = r.trxn_id JOIN simulation_results sim ON sim.id = a.simulation_id
      WHERE a.root_run_id = ? AND a.user_id = ? AND a.status = 'published' AND s.chain_id = ?`,
  [rootId, host.userId, candidate.chainId]);
  let gas = BigInt(maximumGasWei);
  for (const row of rows) {
    if (['prepared', 'claiming', 'signing', 'submitted', 'mismatch'].includes(row.status)) throw new ReviewWorkflowError('WORKFLOW_PENDING_EXECUTION', 'Earlier parent-request transactions must settle before publishing this subtask.');
    if (gasLimit && ['confirmed', 'reverted'].includes(row.status)) {
      if (!row.gas_maximum) throw new ReviewWorkflowError('WORKFLOW_USAGE_UNAVAILABLE', 'Prior reviewed gas evidence is unavailable.');
      gas += BigInt(row.gas_maximum);
    }
    if (row.status !== 'confirmed') continue;
    add('native', row.value);
    if (limits.some((l) => l.chainId === candidate.chainId && l.asset !== 'native') && row.token_spending_json === null) {
      throw new ReviewWorkflowError('WORKFLOW_USAGE_UNAVAILABLE', 'Confirmed token spending evidence is unavailable.');
    }
    const tokens = JSON.parse(row.token_spending_json ?? '{}') as Record<string, string>;
    for (const [token, amount] of Object.entries(tokens)) add(token, amount);
  }
  if (gasLimit && gas > BigInt(gasLimit.amount)) throw new ReviewWorkflowError('WORKFLOW_GAS_LIMIT_EXCEEDED', 'Cumulative reviewed gas across this parent request exceeds its configured limit.');
  for (const limit of limits) if (limit.chainId === candidate.chainId && (totals.get(limit.asset.toLowerCase()) ?? 0n) > BigInt(limit.amount)) {
    throw new ReviewWorkflowError('WORKFLOW_PROMPT_LIMIT_EXCEEDED', 'Spending across subtasks exceeds the configured parent-request limit.');
  }
}
