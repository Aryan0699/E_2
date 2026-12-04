// runner-pool.ts
// Every model call (builder, reviewer, planner) goes through runForHost: it runs on the signed-in user's own model key
// (Settings → API keys) when they saved one, else on the server's default client (configureModelProvider).
//
// The key is looked up per call from core (decrypted there), handed only to an OpenAI client, and cached in memory
// keyed by userId + a hash of the key, so a replaced key gets a new client. It is never logged, traced or put in
// model input; errors that mention the provider are mapped to a fixed message by the caller.

import { createHash } from 'node:crypto';
import OpenAI from 'openai';
import { OpenAIProvider, Runner, run, type Agent, type AgentInputItem, type ModelSettings } from '@openai/agents';
import type { ChatAgentRuntimeDeps } from '../../../../core/src/chat/agent-runtime.js';

type Lookup = NonNullable<ChatAgentRuntimeDeps['credentials']>['model'];

/**
 * The user's own key was refused, or no key is available at all. Its message is fixed and safe to show: the
 * provider's own error text (which can quote part of the key) is never passed on.
 */
export class ModelKeyError extends Error {
  constructor(readonly code: 'MODEL_KEY_REJECTED' | 'MODEL_KEY_MISSING' | 'MODEL_REQUEST_TOO_LARGE' | 'MODEL_RATE_LIMITED' | 'MODEL_TIMEOUT', message: string) {
    super(message);
    this.name = 'ModelKeyError';
  }
}

let lookup: Lookup | undefined;
let serverKey = true;
let api: 'responses' | 'chat_completions' = 'responses';
const MAX_RUNNERS = 64;
const runners = new Map<string, Runner>();

/** Called once by the runtime: where user keys come from, and the API style the server uses by default. */
export function configureRunnerPool(options: { lookup?: Lookup; defaultApi: 'responses' | 'chat_completions'; serverKey?: boolean }): void {
  lookup = options.lookup;
  api = options.defaultApi;
  serverKey = options.serverKey ?? true;
  runners.clear();
}

function runnerFor(userId: string | undefined): Runner | undefined {
  if (!userId || !lookup) return undefined;
  const credential = lookup(userId);
  if (!credential) return undefined;
  const cacheKey = `${userId}:${createHash('sha256').update(`${credential.apiKey}|${credential.baseURL ?? ''}|${credential.api ?? ''}`).digest('hex')}`;
  let runner = runners.get(cacheKey);
  if (!runner) {
    const client = new OpenAI({ apiKey: credential.apiKey, ...(credential.baseURL ? { baseURL: credential.baseURL } : {}), timeout: 640_0000 });
    const useResponses = credential.api === 'responses';
    // The model name comes from the Agent (modelNameFor); the runner only supplies the user's client.
    runner = new Runner({ modelProvider: new OpenAIProvider({ openAIClient: client, useResponses }), tracingDisabled: true });
    for (const key of runners.keys()) if (key.startsWith(`${userId}:`)) runners.delete(key); // drop the old key's client
    if (runners.size >= MAX_RUNNERS) runners.delete(runners.keys().next().value!);
    runners.set(cacheKey, runner);
  }
  return runner;
}

/**
 * The model name to build this caller's Agent with: their saved model when they have their own key, else `fallback`
 * (the server's OPENAI_MODEL). It must be set on the Agent itself: the SDK lets an Agent's model win over the runner's,
 * and derives model settings from it (GPT-5 names add `reasoning`/`text.verbosity`, which other providers reject).
 */
export function modelNameFor(host: { userId?: string }, fallback: string): string {
  if (!host.userId || !lookup) return fallback;
  const credential = lookup(host.userId);
  return credential?.model ?? (credential && !credential.baseURL ? 'gpt-5-mini' : fallback);
}

/**
 * Strips GPT-5+ `reasoning.effort` and `text.verbosity` defaults when the call uses Chat Completions,
 * because those endpoints reject Responses-only parameters.
 */
export function modelSettingsFor(host: { userId?: string }): ModelSettings | undefined {
  const credential = host.userId && lookup ? lookup(host.userId) : undefined;
  const activeApi = credential ? credential.api : api;
  return activeApi === 'responses' ? undefined : { reasoning: { effort: undefined }, text: { verbosity: undefined } };
}

/** Same signature as the SDK's run(); picks the caller's runner from options.context.userId. */
export async function runForHost<A extends Agent<any, any>>(
  agent: A,
  input: AgentInputItem[],
  options: { maxTurns: number; signal: AbortSignal; context: { userId?: string } },
) {
  const runner = runnerFor(options.context.userId);
  if (!runner && !serverKey) throw new ModelKeyError('MODEL_KEY_MISSING', 'No model key is set up. Add your own in Settings → API keys.');
  try {
    return await (runner ? runner.run(agent, input, options) : run(agent, input, options));
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403) {
      throw new ModelKeyError('MODEL_KEY_REJECTED', 'Your model key was rejected by the provider. Update it in Settings → API keys.');
    }
    if (status === 413) throw new ModelKeyError('MODEL_REQUEST_TOO_LARGE', 'The request is too large for your model provider. Try a shorter message.');
    if (status === 429) throw new ModelKeyError('MODEL_RATE_LIMITED', 'Your model provider is rate limiting requests. Try again later.');
    if (error instanceof OpenAI.APIConnectionTimeoutError) throw new ModelKeyError('MODEL_TIMEOUT', 'Your model provider timed out. Try again later.');
    throw error;
  }
}

/** Test seam. */
export function resetRunnerPoolForTests(): void {
  lookup = undefined;
  runners.clear();
}
