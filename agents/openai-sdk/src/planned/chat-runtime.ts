import type { CreateChatAgentRuntime } from '../../../../core/src/chat/agent-runtime.js';
import { queryOne } from '../../../../core/src/db/index.js';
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
    createRuntime: ({ store, agent, config, closeTools }) => createPlannedRuntime({
      store, workflows: new DbWorkflowStore(), agent, execution,
      planner: createPlanner({ model: config.openai.model, maxSteps: config.planner.maxSteps, maxTokens: config.executor.maxTokensPerTurn }),
      maxSteps: config.planner.maxSteps, tokenBudget: config.executor.maxTokensPerTurn,
      historyLimit: config.store.historyLimit, clarify: config.clarify,
      runTimeoutMs: deps.runTimeoutMs ?? 180_000,
      origins: (host, value) => createReviewedExecution(host, host.turnId).origins(referencesIn(value)),
      published: (taskId) => queryOne<{ simulation_id: string }>("SELECT simulation_id FROM transaction_attempts WHERE task_id = ? AND status = 'published' ORDER BY attempt_number DESC LIMIT 1", [taskId])?.simulation_id,
      close: closeTools,
    }),
  });
};
