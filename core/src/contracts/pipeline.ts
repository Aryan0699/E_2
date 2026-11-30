// pipeline.ts
// The contract pipeline behind every contract tool (both routing experiments) and the evaluation harness:
//   spec -> zod mapping -> intent checks -> route -> OpenZeppelin build | RAG job -> artifact (+ deploy plan)
// Returns only statuses, ids and feature names to the model: never source, bytecode, addresses or names.

import { randomUUID } from 'node:crypto';

import { encodeDeployData, type Abi, type Address } from 'viem';

import { BuildError, buildWizardArtifact, chainProfile, saltFor, type BuiltArtifact, type PlannedStep } from './build.js';
import { compile, CompileError } from './compile.js';
import type { JsonLlm } from './llm.js';
import { extractRequirements, type RagClient } from './rag.js';
import { decideRoute, type RouteDecision, type RoutingMode, type ToolChoice } from './route.js';
import { buildRiskReport, riskSummaryLines, type RiskReport } from './risk.js';
// applyOutbound + planSurrogates: used by the (disabled) redaction block in startRag.
import { restoreSource, type SurrogatePlan } from './surrogates.js';
import { mapSpec, type ContractSpec, type MappedSpec } from './spec.js';
import { getArtifact, getJob, logRouting, saveArtifact, saveJob } from './store.js';
import { CREATE2_FACTORY_ADDRESS } from '../domain/execution-intent.js';
import { getContractAddress, type Hex } from 'viem';

export type BuildResult =
  | { status: 'built'; artifactId: string; origin: 'openzeppelin' | 'rag' | 'user'; contractType: string; features: readonly string[];
      upgradeable: string; deploySteps: number; next: string; risk?: RiskReport }
  | { status: 'generating'; jobId: string; next: string }
  | { status: 'needs_clarification'; question: string; next: string }
  | { status: 'needs_fix'; problems: readonly string[]; next: string }
  | { status: 'failed'; code: string; message: string };

export interface PipelineDeps {
  readonly llm: JsonLlm | null;
  readonly rag: RagClient | null;
  /** false only for local development without chat history (CONTRACT_INTENT_CHECK=off). */
  readonly requireIntentCheck: boolean;
  /** Custom (unaudited) contracts on mainnets need an explicit opt-in. */
  readonly allowRagOnMainnet: boolean;
  /** How long one poll call may wait for a running RAG job before answering "generating" (default 0 = no wait). */
  readonly pollWaitMs?: number;
}

export interface BuildRequest {
  readonly mode: RoutingMode;
  readonly tool: ToolChoice;
  readonly chainId: number;
  readonly owner: Address;
  readonly userId: string;
  readonly sessionId: string;
  /** The user's sanitized words for this request (placeholders intact); null when unavailable. */
  readonly userText: string | null;
  /** Resolved spec (real values) for building, and the same spec as the model wrote it (for the intent checks). */
  readonly spec?: ContractSpec;
  readonly unresolvedSpec?: ContractSpec;
  /** custom tool only */
  readonly custom?: { readonly name: string; readonly symbol?: string; readonly description: string };
  /** Real values of the placeholders the model passed (from the gate's resolution); used to fill RAG requirements. */
  readonly placeholderValues?: Readonly<Record<string, string>>;
}

/**
 * Placeholder -> real value, by aligning each string as the model wrote it with the same string after the reference
 * gate resolved it ("<Number2>% tax" vs "2% tax" -> <Number2> = "2"). Only exact, unambiguous alignments count.
 */
export function alignPlaceholders(unresolved: unknown, resolved: unknown, out: Record<string, string> = {}): Record<string, string> {
  if (typeof unresolved === 'string' && typeof resolved === 'string') {
    const tokens = unresolved.match(/<[A-Za-z_]+\d+>/g);
    if (!tokens) return out;
    const pattern = unresolved.split(/(<[A-Za-z_]+\d+>)/).map((part) => (/^<[A-Za-z_]+\d+>$/.test(part) ? '(.+?)' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
    const match = new RegExp(`^${pattern}$`, 's').exec(resolved);
    tokens.forEach((token, i) => { const value = match?.[i + 1]; if (value !== undefined && out[token] === undefined) out[token] = value; });
  } else if (Array.isArray(unresolved) && Array.isArray(resolved)) {
    unresolved.forEach((u, i) => alignPlaceholders(u, resolved[i], out));
  } else if (unresolved && resolved && typeof unresolved === 'object' && typeof resolved === 'object') {
    for (const [k, v] of Object.entries(unresolved)) alignPlaceholders(v, (resolved as Record<string, unknown>)[k], out);
  }
  return out;
}

/** Fills placeholders in every string; returns the placeholders that had no known value. */
export function fillPlaceholders<T>(value: T, values: Readonly<Record<string, string>>, missing: Set<string> = new Set()): { value: T; missing: Set<string> } {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(/<[A-Za-z_]+\d+>/g, (t) => { if (values[t] === undefined) missing.add(t); return values[t] ?? t; });
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value) as T, missing };
}

const NEXT_BUILT = 'Tell the user what will be created (type and features), then call propose_transaction with steps ' +
  '[{"kind":"contract_deploy","artifactId":"<artifactId>"}] so it is simulated and the user can approve it in their app.';
const NEXT_GENERATING = 'A custom contract is being generated and tested (this takes minutes). Now call ' +
  'the same tool again right away with only {"chainId":<chainId>,"jobId":"<jobId>"}; each call waits for the job. Keep calling until it returns built or failed; do not end your turn or ask the user to wait.';

export async function buildContract(req: BuildRequest, deps: PipelineDeps): Promise<BuildResult> {
  try {
    chainProfile(req.chainId);
  } catch (error) {
    return failed(error);
  }
  const mapped: MappedSpec | null = req.spec ? mapSpec(req.spec) : null;

  const decision = decideRoute({ mode: req.mode, tool: req.tool, mapped });
  try {
    logRouting({ mode: req.mode, tool: req.tool, userId: req.userId, sessionId: req.sessionId, userText: req.userText ?? '',
      spec: req.unresolvedSpec ?? req.spec ?? req.custom ?? null, decision, intent: null });
  } catch { /* the log is for experiments; never block a build on it */ }

  return act(decision, req, deps, mapped);
}

async function act(decision: RouteDecision, req: BuildRequest, deps: PipelineDeps, mapped: MappedSpec | null): Promise<BuildResult> {
  switch (decision.route) {
    case 'fix':
      return { status: 'needs_fix', problems: decision.problems, next: 'Correct the spec so it covers exactly what the user asked, then call the tool again. Do not ask the user unless a value is truly missing.' };
    case 'clarify':
      return { status: 'needs_clarification', question: decision.question, next: 'Ask the user this question, then call the tool again with their answer included.' };
    case 'openzeppelin':
      return buildOpenZeppelin(req, mapped!);
    case 'rag':
      return startRag(req, deps, mapped);
  }
}

function buildOpenZeppelin(req: BuildRequest, mapped: MappedSpec): BuildResult {
  const artifactId = `ctr-${randomUUID()}`;
  let built: BuiltArtifact;
  try {
    built = buildWizardArtifact({ mapped, chainId: req.chainId, owner: req.owner, artifactId });
  } catch (error) {
    return failed(error);
  }
  saveArtifact({
    id: artifactId, userId: req.userId, sessionId: req.sessionId, chainId: req.chainId, ownerAddress: req.owner,
    origin: 'openzeppelin', contractType: mapped.type, spec: req.spec, sources: { ...built.sources }, contracts: { ...built.contracts },
    steps: built.steps, expectations: built.expectations, reports: {}, createdAt: Date.now(),
  });
  return {
    status: 'built', artifactId, origin: 'openzeppelin', contractType: mapped.type, features: mapped.featureIds,
    upgradeable: mapped.upgradeable, deploySteps: built.steps.length, next: NEXT_BUILT,
  };
}

async function startRag(req: BuildRequest, deps: PipelineDeps, mapped: MappedSpec | null): Promise<BuildResult> {
  if (!chainProfile(req.chainId).testnet && !deps.allowRagOnMainnet) {
    return { status: 'failed', code: 'CUSTOM_CONTRACT_TESTNET_ONLY', message: 'Custom (non-standard) contracts can only be deployed on test networks.' };
  }
  if (!deps.rag || !deps.llm) return { status: 'failed', code: 'CUSTOM_CONTRACTS_UNAVAILABLE', message: 'Custom contract generation is not configured on this server.' };
  if (!req.userText) return { status: 'failed', code: 'INTENT_CHECK_UNAVAILABLE', message: "The user's request is not available." };

  // REDACTION DISABLED FOR NOW: real values go to the requirement extractor and the RAG service (as before the
  // privacy work). Any placeholder still in the text is filled from what the tool call resolved; userText normally
  // arrives with real values already (build_contract.ts realUserRequest).
  const userText = fillPlaceholders(req.userText, req.placeholderValues ?? {});
  if (userText.missing.size > 0) {
    return { status: 'needs_fix', problems: [`The request uses ${[...userText.missing].join(', ')} but the tool input does not contain ${userText.missing.size > 1 ? 'them' : 'it'}. Include the user's complete request (every value) in the description/spec.`],
      next: 'Call the tool again with every value the user gave.' };
  }
  const { extracted } = await extractRequirements(deps.llm, userText.value);
  if (extracted.ambiguities[0]) {
    return { status: 'needs_clarification', question: extracted.ambiguities[0], next: 'Ask the user this question, then call the tool again.' };
  }
  if (extracted.requirements.length === 0) {
    return { status: 'needs_clarification', question: 'What exactly should the contract do?', next: 'Ask the user, then call the tool again.' };
  }
  const jobId = `job-${randomUUID()}`;
  const request = {
    job_id: jobId, chain_id: req.chainId, evm_version: chainProfile(req.chainId).evmVersion, request_text: userText.value,
    spec: req.spec ?? req.custom ?? {}, extracted, leftovers: mapped?.leftovers ?? [],
  };

  /* REDACTION (re-enable by swapping this block in for the request above; see surrogates.ts and the RAG service's
     solidity_rag/bindings.py). Extraction then runs on the sanitized req.userText instead of userText.value.
  // Privacy: the RAG service (and its LLM) never gets a real private value. Placeholders become neutral stand-ins;
  // the real values are restored into the generated source locally (pollRagJob) before recompiling.
  const plan = planSurrogates(req.placeholderValues ?? {});
  const filled = applyOutbound({
    request_text: req.userText, extracted, spec: req.spec ?? req.custom ?? {}, leftovers: mapped?.leftovers ?? [],
  }, plan);
  if (filled.missing.size > 0) {
    return { status: 'needs_fix', problems: [`The request uses ${[...filled.missing].join(', ')} but the tool input does not contain ${filled.missing.size > 1 ? 'them' : 'it'}. Include the user's complete request (every value) in the description/spec.`],
      next: 'Call the tool again with every value the user gave.' };
  }
  const request = {
    job_id: jobId, chain_id: req.chainId, evm_version: chainProfile(req.chainId).evmVersion, ...filled.value,
    // Numbers: identifier + real value, for the RAG service's compiler and tests ONLY (it never puts them in a prompt).
    bindings: plan.bindings,
  };
  // ...and save the job with { ...request, restore: plan.restore } below.
  */
  try {
    await deps.rag.submit(request);
  } catch {
    return { status: 'failed', code: 'CUSTOM_CONTRACTS_UNAVAILABLE', message: 'The custom contract service is not reachable.' };
  }
  saveJob({ id: jobId, userId: req.userId, sessionId: req.sessionId, chainId: req.chainId, status: 'queued', stage: null, failure: null, request, artifactId: null });
  return { status: 'generating', jobId, next: NEXT_GENERATING };
}

/** Polls a RAG job; on success recompiles the source here and stores a deployable artifact. */
export async function pollRagJob(input: { jobId: string; userId: string; owner: Address }, deps: PipelineDeps): Promise<BuildResult> {
  const job = getJob(input.jobId, input.userId);
  if (!job) return { status: 'failed', code: 'JOB_NOT_FOUND', message: 'No such contract job for this user.' };
  if (job.artifactId) return builtFromArtifact(job.artifactId, input.userId);
  if (!deps.rag) return { status: 'failed', code: 'CUSTOM_CONTRACTS_UNAVAILABLE', message: 'Custom contract generation is not configured on this server.' };

  // Wait here (not in the model, which has no timer) until the job finishes or the wait budget runs out.
  const deadline = Date.now() + (deps.pollWaitMs ?? 0);
  let remote = await deps.rag.status(input.jobId);
  while ((remote.status === 'queued' || remote.status === 'running') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    remote = await deps.rag.status(input.jobId);
  }
  if (remote.status === 'queued' || remote.status === 'running') {
    saveJob({ ...job, status: remote.status, stage: remote.stage });
    return { status: 'generating', jobId: input.jobId, next: `Still working (stage: ${remote.stage ?? 'queued'}). Call this tool again right now with the same {"jobId":"${input.jobId}"}. Keep calling until it returns built or failed; do not end your turn.` };
  }
  if (remote.status === 'failed' || !remote.result) {
    saveJob({ ...job, status: 'failed', stage: remote.stage, failure: remote.failure });
    return { status: 'failed', code: `CUSTOM_${(remote.failure?.code ?? 'FAILED').toUpperCase()}`,
      message: `The custom contract did not pass ${remote.failure?.stage ?? 'its checks'}; nothing will be deployed.` };
  }

  // REDACTION (disabled): with stand-ins on, real values were put back here, locally (text only inside string
  // literals). With no restore map on the job this is a no-op, so it is safe either way.
  const restore = (job.request as { restore?: SurrogatePlan['restore'] }).restore ?? [];
  const source = restore.length ? restoreSource(remote.result.source, { outbound: {}, restore, bindings: [] }) : remote.result.source;
  // Never trust the service's build: recompile with core's pinned toolchain, constructor must be (address owner).
  const artifactId = `ctr-${randomUUID()}`;
  let steps: PlannedStep[];
  let compiled;
  try {
    compiled = compile({ 'Rag.sol': source }, chainProfile(job.chainId).evmVersion);
    const main = compiled[`Rag.sol:${remote.result.contract_name}`];
    if (!main) throw new BuildError('RAG_CONTRACT_MISSING', 'The generated contract was not found after compiling.');
    const ctor = (main.abi as { type: string; inputs?: { type: string }[] }[]).find((x) => x.type === 'constructor');
    if ((ctor?.inputs ?? []).map((i) => i.type).join(',') !== 'address') throw new BuildError('RAG_CONSTRUCTOR', 'The generated constructor must take only the owner address.');
    const initCode = encodeDeployData({ abi: main.abi as Abi, bytecode: main.bytecode, args: [input.owner] });
    const salt = saltFor(input.owner, artifactId, 'main');
    steps = [{
      label: 'main', kind: 'contract_deploy', to: CREATE2_FACTORY_ADDRESS as Address, data: `${salt}${initCode.slice(2)}` as Hex,
      creates: getContractAddress({ opcode: 'CREATE2', from: CREATE2_FACTORY_ADDRESS as Address, salt, bytecode: initCode }),
    }];
  } catch (error) {
    saveJob({ ...job, status: 'failed', stage: 'core_recompile', failure: { stage: 'core_recompile', code: 'RECOMPILE_FAILED', message: 'recompile failed' } });
    return failed(error instanceof CompileError ? new BuildError('RECOMPILE_FAILED', 'The generated contract did not compile with the pinned compiler.') : error);
  }
  saveArtifact({
    id: artifactId, userId: input.userId, sessionId: job.sessionId, chainId: job.chainId, ownerAddress: input.owner, origin: 'rag',
    contractType: 'custom', spec: job.request, sources: { 'Rag.sol': source }, contracts: compiled,
    steps, expectations: { type: 'custom', owner: input.owner, main: steps[0]!.creates!, upgradeable: 'none', featuresOn: [], featuresOff: [] },
    reports: { ...remote.result.reports, untested_requirements: remote.result.untested_requirements, requirements_mapping: remote.result.requirements_mapping },
    createdAt: Date.now(),
  });
  saveJob({ ...job, status: 'succeeded', stage: 'done', artifactId });
  return builtFromArtifact(artifactId, input.userId);
}

function builtFromArtifact(artifactId: string, userId: string): BuildResult {
  const a = getArtifact(artifactId, userId);
  if (!a) return { status: 'failed', code: 'ARTIFACT_NOT_FOUND', message: 'The contract could not be found.' };
  const base = {
    status: 'built' as const, artifactId, origin: a.origin, contractType: a.contractType, features: a.expectations.featuresOn,
    upgradeable: a.expectations.upgradeable, deploySteps: a.steps.length,
  };
  if (a.origin !== 'rag') return { ...base, next: NEXT_BUILT };
  const risk = buildRiskReport(a.reports, list(a.reports['untested_requirements']));
  return { ...base, risk, next: `${NEXT_BUILT} ${riskInstruction(risk)}` };
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);

/** What the model must tell the user about a custom contract before anything is deployed. */
export function riskInstruction(risk: RiskReport): string {
  return 'Tell the user ALL of the following, in plain words and without contradicting it (never say "nothing was found" or "passed" for anything listed as failed):\n' +
    `${riskSummaryLines(risk).join('\n')}\n` +
    'Then tell them the contract will now be simulated and they will be asked whether to deploy it; nothing is deployed unless they approve. ' +
    'They can open the "Show code" button in the chat header to read the code and the test results.';
}

function failed(error: unknown): BuildResult {
  if (error instanceof BuildError) return { status: 'failed', code: error.code, message: error.message };
  if (error instanceof CompileError) return { status: 'failed', code: 'COMPILE_FAILED', message: 'The contract did not compile.' };
  return { status: 'failed', code: 'BUILD_FAILED', message: 'The contract could not be built.' };
}
