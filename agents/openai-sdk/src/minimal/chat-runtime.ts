import type { CreateChatAgentRuntime } from '../../../../core/src/chat/agent-runtime.js';
import { createConfiguredRuntime } from '../shared/chat-runtime.js';
import { createMinimalRuntime } from './runtime.js';

export const createChatAgentRuntime: CreateChatAgentRuntime = (deps) => createConfiguredRuntime(deps, {
  name: 'minimal-wallet',
  createRuntime: ({ store, agent, config, closeTools }) => createMinimalRuntime({
    store, agent, historyLimit: config.store.historyLimit, clarify: config.clarify, close: closeTools,
  }),
});
