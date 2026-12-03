// mcp_tools/build_contract.ts
// Contract tools: build_standard_contract + build_custom_contract. The LLM judges the route (no server-side default); on the standard tool
// the zod mapping still runs and any field the OpenZeppelin catalog cannot express overrides the choice to custom.
// All logic lives in core/src/contracts; this file is only the MCP adapter.

import { z } from 'zod';

import { catalogForLlm, CONTRACT_TYPES } from '../../contracts/catalog.js';
import { llmFromEnv } from '../../contracts/llm.js';
import { alignPlaceholders, buildContract, pollRagJob, type BuildResult, type PipelineDeps } from '../../contracts/pipeline.js';
import { ragClientFromEnv } from '../../contracts/rag.js';
import { ContractSpecSchema, type ContractSpec } from '../../contracts/spec.js';
import { currentUserRequest } from '../../contracts/store.js';
import { contractRedactionOn } from '../../contracts/surrogates.js';
import type { ToolContext } from '../define_tool.js';
import { ToolError, invalidInput, throwIfAborted } from '../utils/errors.js';

/** Filled by the agent host (resolving-mcp-server.ts), never by the model; hidden from the model's schema. */
const HostArg = z.object({
  userId: z.string().max(1024),
  chatSessionId: z.string().max(1024),
  /** The chat turn, stored on the artifact so the report card under this reply opens exactly this contract. */
  turnId: z.string().max(1024).optional(),
  unresolvedArgs: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict().optional();

const ChainId = z.number().int().positive().safe();
const JobId = z.string().regex(/^job-[0-9a-f-]{36}$/).optional().describe('Pass only to fetch the result of a custom contract that is still generating.');

const StandardSpecSchema = ContractSpecSchema.extend({ contract_type: z.enum(CONTRACT_TYPES) });
export const BuildStandardContractSchema = z.object({
  chainId: ChainId,
  spec: StandardSpecSchema.optional(),
  /** A request outside the OpenZeppelin catalog is generated as a custom job; poll it through this tool with the jobId. */
  jobId: JobId,
  _host: HostArg,
}).strict();

export const BuildCustomContractSchema = z.object({
  chainId: ChainId,
  name: z.string().trim().min(1).max(64).optional(),
  symbol: z.string().trim().min(1).max(16).optional(),
  description: z.string().trim().min(1).max(4000).optional().describe('Everything the user asked the contract to do, in full.'),
  jobId: JobId,
  _host: HostArg,
}).strict();

export interface ContractToolRuntime {
  readonly deps: PipelineDeps;
  /** The connected wallet: the contract owner. */
  getOwner(): Promise<`0x${string}` | undefined> | `0x${string}` | undefined;
  /** Host identity from the MCP process environment; never from the model. */
  getHost(): { readonly userId: string; readonly sessionId: string } | undefined;
  readUserRequest(userId: string, chatSessionId: string): string | null;
  /** The chat's placeholder -> real value function (vault). Used while redaction is disabled (see context()). */
  rehydrate?(userId: string, chatSessionId: string): (text: string) => string;
  /** CONTRACT_LLM_REDACTION=on: every placeholder -> typed value of this chat (vault), so the pipeline knows which
   *  words are names (stand-ins) and addresses (dummy addresses); numbers stay as they are. */
  knownValues?(userId: string, chatSessionId: string): Record<string, string>;
}

let runtime: ContractToolRuntime | undefined;

export function configureContractToolRuntime(configured: ContractToolRuntime): void {
  runtime = configured;
}

export function createContractToolRuntime(options: Pick<ContractToolRuntime, 'getOwner' | 'getHost' | 'rehydrate' | 'knownValues'>, env: NodeJS.ProcessEnv = process.env): ContractToolRuntime {
  return {
    ...options,
    deps: {
      llm: llmFromEnv(env),
      rag: ragClientFromEnv(env),
      requireIntentCheck: env['CONTRACT_INTENT_CHECK'] !== 'off',
      allowRagOnMainnet: env['CONTRACT_RAG_MAINNET'] === 'on',
      pollWaitMs: Number(env['CONTRACT_POLL_WAIT_MS'] || 60_000),
    },
    readUserRequest: currentUserRequest,
  };
}

async function context(host: z.infer<typeof HostArg>) {
  if (!runtime) {
    throw new ToolError('INTERNAL_ERROR', 'Contract tools are not configured on this server.', { cause: new Error('configureContractToolRuntime() was not called') });
  }
  const identity = runtime.getHost();
  if (!identity) throw new ToolError('INTERNAL_ERROR', 'Contract tools are not configured on this server.', { cause: new Error('no host identity') });
  const owner = await runtime.getOwner();
  if (!owner) {
    throw new ToolError('INVALID_INPUT', 'No connected wallet to own the contract.', { hint: 'Ask the user to connect their wallet first.' });
  }
  // The chat scope is trusted only for the same user this server runs for.
  const scoped = host && host.userId === identity.userId ? host : undefined;
  return {
    rt: runtime, owner, userId: identity.userId, sessionId: scoped?.chatSessionId ?? identity.sessionId,
    turnId: scoped?.turnId,
    // REDACTION (disabled for now). With redaction ON the pipeline got the firewall-sanitized request (placeholders):
    // userText: scoped ? runtime.readUserRequest(scoped.userId, scoped.chatSessionId) : null,
    // With redaction OFF it gets the user's real words, so requirement extraction and the RAG generator see every value
    // (no "what percent?" questions, no missing-value errors).
    userText: scoped ? realUserRequest(runtime, scoped.userId, scoped.chatSessionId) : null,
    unresolved: scoped?.unresolvedArgs ?? null,
    knownValues: scoped && contractRedactionOn() ? knownValuesOf(runtime, scoped.userId, scoped.chatSessionId) : {},
  };
}

/** The stored (sanitized) request with real values put back from this chat's vault. */
function realUserRequest(rt: ContractToolRuntime, userId: string, chatSessionId: string): string | null {
  const text = rt.readUserRequest(userId, chatSessionId);
  if (text === null || !rt.rehydrate) return text;
  try {
    return rt.rehydrate(userId, chatSessionId)(text);
  } catch {
    return text;
  }
}

function knownValuesOf(rt: ContractToolRuntime, userId: string, chatSessionId: string): Record<string, string> {
  try {
    return rt.knownValues?.(userId, chatSessionId) ?? {};
  } catch {
    return {};
  }
}

function unresolvedSpec(unresolved: Record<string, unknown> | null): ContractSpec | undefined {
  const parsed = ContractSpecSchema.safeParse(unresolved?.['spec']);
  return parsed.success ? parsed.data : undefined;
}

export async function buildStandardContractTool(input: z.infer<typeof BuildStandardContractSchema>, ctx: ToolContext = {}): Promise<BuildResult> {
  const parsed = BuildStandardContractSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!parsed.data.spec && !parsed.data.jobId) throw new ToolError('INVALID_INPUT', 'spec is required unless jobId is given.');
  const c = await context(parsed.data._host);
  throwIfAborted(ctx.signal);
  // The router can send a standard request to custom generation: its follow-up poll arrives here with only the jobId.
  if (parsed.data.jobId) return pollRagJob({ jobId: parsed.data.jobId, userId: c.userId, owner: c.owner, ...(c.turnId ? { turnId: c.turnId } : {}) }, c.rt.deps);
  if (!parsed.data.spec) throw new ToolError('INVALID_INPUT', 'spec is required.');
  const unresolved = unresolvedSpec(c.unresolved);
  return buildContract({
    mode: 'llm_judge', tool: 'standard', chainId: parsed.data.chainId, owner: c.owner, userId: c.userId, sessionId: c.sessionId,
    userText: c.userText, spec: parsed.data.spec, ...(unresolved ? { unresolvedSpec: unresolved } : {}),
    placeholderValues: alignPlaceholders(c.unresolved, parsed.data), knownValues: c.knownValues,
    ...(c.turnId ? { turnId: c.turnId } : {}),
  }, c.rt.deps);
}

export async function buildCustomContractTool(input: z.infer<typeof BuildCustomContractSchema>, ctx: ToolContext = {}): Promise<BuildResult> {
  const parsed = BuildCustomContractSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  const c = await context(parsed.data._host);
  throwIfAborted(ctx.signal);
  if (parsed.data.jobId) return pollRagJob({ jobId: parsed.data.jobId, userId: c.userId, owner: c.owner, ...(c.turnId ? { turnId: c.turnId } : {}) }, c.rt.deps);
  if (!parsed.data.name || !parsed.data.description) throw new ToolError('INVALID_INPUT', 'name and description are required unless jobId is given.');
  // Custom code is always a plain constructor(address initialOwner) contract: it can never be a proxy, so its
  // mapping check would always fail. Upgradeability exists only on the standard OpenZeppelin path.
  if (/(proxy|proxies|upgradeable|upgradable|upgradeability|uups|transparent)/i.test(`${parsed.data.name} ${parsed.data.description}`)) {
    throw new ToolError('INVALID_INPUT', 'Custom contracts cannot be upgradeable or proxies. Call build_standard_contract with spec.upgradeable set to "transparent" or "uups" (contract_type "generic" when the user wants no token); move any requirement the catalog cannot express to a separate plain custom contract only if the user asks.');
  }
  return buildContract({
    mode: 'llm_judge', tool: 'custom', chainId: parsed.data.chainId, owner: c.owner, userId: c.userId, sessionId: c.sessionId,
    userText: c.userText, custom: { name: parsed.data.name, description: parsed.data.description, ...(parsed.data.symbol ? { symbol: parsed.data.symbol } : {}) },
    ...(c.turnId ? { turnId: c.turnId } : {}),
    placeholderValues: alignPlaceholders(c.unresolved, parsed.data), knownValues: c.knownValues,
  }, c.rt.deps);
}

// The planner reads only the first sentence: keep it about designing for review, never about sending funds.
const FIRST = 'Designs a smart contract the user asked for and prepares it for their review; it never deploys, signs or sends anything.';
const SPEC_RULES =
  'Tooling preferences (compile/deploy with Remix, Hardhat, Foundry, Truffle, a solc version, verification) are NOT contract requirements: never put them in the spec, extra_requirements or description. ' +
  'Fill the spec from the user\'s words only: every feature/param needs "quote" = the user\'s exact words (keep placeholders ' +
  'like <Number1> verbatim). Put EVERY requirement no listed feature/param means EXACTLY into extra_requirements: never drop one, ' +
  'never stretch a feature to fit (read each NOT list). name/symbol exactly as the user wrote them. Results: built -> follow "next"; ' +
  'needs_fix -> correct the spec and call again; needs_clarification -> ask the user the question; generating -> immediately call again with the jobId (each call waits), repeating until built or failed.';

export function contractToolDefinitions() {
  return [
    {
      name: 'build_standard_contract',
      description: `${FIRST} You (the model) judge the route; neither tool is a default. Choose this tool ONLY when EVERY requirement in the user's request is exactly one contract type, feature, param or upgradeability option in the OpenZeppelin catalog below (read each definition and its NOT list). If even one requirement is not listed, or you are unsure, use build_custom_contract instead. Safety net: the server re-validates the spec against a strict schema; anything in extra_requirements, an unknown feature, or a feature that does not fit the type sends the request to custom generation automatically, so never drop or stretch a requirement to make it fit. ${SPEC_RULES}\n${catalogForLlm()}`,
      schema: BuildStandardContractSchema, handler: buildStandardContractTool,
    },
    {
      name: 'build_custom_contract',
      description: `${FIRST} Choose this tool when the request needs anything the OpenZeppelin catalog (see build_standard_contract) does not define exactly: business logic, value flows (ETH/token deposits, withdrawals, payments, fees), time rules, limits, lists of users, or any item on the catalog's "Never standard" list. The contract is generated, compiled, tested and security-scanned, then reported with a vulnerability score. Pass the user's complete request in description (every value, nothing dropped). Results as for build_standard_contract.`,
      schema: BuildCustomContractSchema, handler: buildCustomContractTool,
    },
  ];
}
