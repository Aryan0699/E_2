import type { CreateChatAgentRuntime } from '../../../../core/src/chat/agent-runtime.js';
import { getConfig } from '../../../../core/src/config/env.js';
import { queryOne } from '../../../../core/src/db/index.js';
import { createProceedsReader } from '../../../../core/src/execution/verified-proceeds.js';
import { referencesIn } from '../../../../core/src/transactions/intent-review.js';
import { createReviewedExecution } from '../../../../core/src/transactions/reviewed-execution.js';
import { createConfiguredRuntime } from '../shared/chat-runtime.js';
import { createPlanner } from './planner.js';
import { createPlannedRuntime } from './runtime.js';
import { DbWorkflowStore } from './store.js';

export const createChatAgentRuntime: CreateChatAgentRuntime = async (deps) => {
  const { execution } = deps;
  if (!execution) throw new Error('The planned runtime requires the host execution service and events.');
  return createConfiguredRuntime(deps, {
    name: 'planned-wallet',
    createRuntime: ({ store, agent, config, closeTools }) => {
      const core = getConfig();
      const reader = createProceedsReader({ rpcUrls: core.execution.rpcUrls, timeoutMs: core.execution.rpcTimeoutMs });
      return createPlannedRuntime({
        store, workflows: new DbWorkflowStore(), agent, execution,
        planner: createPlanner({ model: config.openai.model, maxSteps: config.planner.maxSteps, maxTokens: config.planner.maxTokens }),
        maxSteps: config.planner.maxSteps, tokenBudget: config.executor.maxTokensPerTurn,
        workflowTokenBudget: config.planner.workflowMaxTokens, plannerTokenBudget: config.planner.maxTokens,
        historyLimit: config.store.historyLimit, clarify: config.clarify,
        runTimeoutMs: deps.runTimeoutMs ?? 180_000,
        origins: (host, value) => createReviewedExecution(host, host.turnId).origins(referencesIn(value)),
        published: (taskId) => queryOne<{ simulation_id: string }>("SELECT simulation_id FROM transaction_attempts WHERE task_id = ? AND status = 'published' ORDER BY attempt_number DESC LIMIT 1", [taskId])?.simulation_id,
        // Confirmed proceeds become placeholders with a recorded origin, so dependent stages and the reviewer can use them.
        proceeds: async (host, stage, txHashes) => {
          const save = deps.references?.saveNumber;
          if (!save || !host.walletAddress || host.walletChainId === undefined) return [];
          const workflow = createReviewedExecution(host, stage.taskId);
          const received = await reader.read({ chainId: host.walletChainId, wallet: host.walletAddress, txHashes, userId: host.userId });
          const out = [];
          for (const item of received) {
            const amountRef = await save(item.amount, { userId: host.userId, chatSessionId: host.chatSessionId });
            workflow.recordOrigins([{ ref: amountRef, tool: 'verified_proceeds', input: { stage: stage.id, token: item.token }, inputRefs: [],
              output: { unit: 'base_units', asset: { kind: 'erc20', chainId: host.walletChainId, decimals: item.decimals, decimalsSource: 'onchain',
                address: item.token, ...(item.symbol ? { symbol: item.symbol } : {}), blockNumber: item.blockNumber } } }]);
            out.push({ amountRef, unit: 'base_units' as const, token: item.token, decimals: item.decimals, chainId: host.walletChainId, ...(item.symbol ? { symbol: item.symbol } : {}) });
          }
          return out;
        },
        ...(deps.events ? { events: deps.events } : {}),
        close: closeTools,
      });
    },
  });
};
