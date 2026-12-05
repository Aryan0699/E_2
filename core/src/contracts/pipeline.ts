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
import { buildRiskReport, type RiskReport } from './risk.js';
// applyOutbound + redactForLlm: redacts Ethereum addresses for LLM and RAG calls; token names, symbols and numeric values pass through verbatim.
import { applyOutbound, contractRedactionOn, NO_SURROGATES, redactForLlm, restoreSource, standInsToPlaceholders, type SurrogatePlan } from './surrogates.js';
import { mapSpec, type ContractSpec, type MappedSpec } from './spec.js';
import { getLogger } from '../logger/logger.js';
import { getArtifact, getJob, logRouting, saveArtifact, saveJob } from './store.js';
import { CREATE2_FACTORY_ADDRESS } from '../domain/execution-intent.js';
import { getContractAddress, type Hex } from 'viem';

export type BuildResult =
  | { status: 'built'; artifactId: string; origin: 'openzeppelin' | 'rag' | 'user'; contractType: string; features: readonly string[];
      upgradeable: string; deploySteps: number; next: string; risk?: RiskReport }
  /** `stage` is the generator's current step (retrieve, generate, compile, slither, tests...), for the advanced-mode trace. */
  | { status: 'generating'; jobId: string; next: string; stage?: string }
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
  /** The chat turn this build belongs to, stored on the artifact so its report card opens exactly this contract. */
  readonly turnId?: string;
  /** CONTRACT_LLM_REDACTION=on only: every placeholder -> typed value the firewall stored for this chat. */
  readonly knownValues?: Readonly<Record<string, string>>;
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

const NEXT_FIX = 'Correct the spec so it covers exactly what the user asked, then call the tool again. Do not ask the user unless a value is truly missing.';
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
      return { status: 'needs_fix', problems: decision.problems, next: NEXT_FIX };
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
    // A name the Wizard cannot turn into a compilable contract is a spec problem the model can correct (ask the
    // user for another name), not a dead end: returning needs_fix keeps the turn recoverable.
    if (error instanceof BuildError && error.code === 'NAME_UNUSABLE') {
      return { status: 'needs_fix', problems: [error.message], next: NEXT_FIX };
    }
    return failed(error);
  }
  saveArtifact({
    id: artifactId, userId: req.userId, sessionId: req.sessionId, chainId: req.chainId, ownerAddress: req.owner,
    origin: 'openzeppelin', contractType: mapped.type, spec: req.spec, sources: { ...built.sources }, contracts: { ...built.contracts },
    steps: built.steps, expectations: built.expectations, reports: {}, createdAt: Date.now(),
    turnId: req.turnId ?? null,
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

  const userText = fillPlaceholders(req.userText, req.placeholderValues ?? {});
  if (userText.missing.size > 0) {
    return { status: 'needs_fix', problems: [`The request uses ${[...userText.missing].join(', ')} but the tool input does not contain ${userText.missing.size > 1 ? 'them' : 'it'}. Include the user's complete request (every value) in the description/spec.`],
      next: 'Call the tool again with every value the user gave.' };
  }
  // CONTRACT_LLM_REDACTION=on: names and contract addresses (never numeric values) become stand-ins before the LLM and
  // RAG calls. Off (default): the request goes as the user typed it, and there is nothing to restore afterwards.
  const redact = contractRedactionOn();
  const { text: redactedText, plan } = redact
    ? redactForLlm(userText.value, req.placeholderValues ?? {}, req.knownValues ?? {})
    : { text: userText.value, plan: NO_SURROGATES };
  process.stderr.write(`[pipeline] extractRequirements → LLM (redaction=${redact ? 'on' : 'off'}, length=${redactedText.length})\n`);
  const { extracted } = await extractRequirements(deps.llm, redactedText);
  if (extracted.ambiguities[0]) {
    // The question is about stand-ins: the agent gets the placeholders it knows instead (no-op with redaction off).
    return { status: 'needs_clarification', question: standInsToPlaceholders(extracted.ambiguities[0], plan), next: 'Ask the user this question, then call the tool again.' };
  }
  if (extracted.requirements.length === 0) {
    return { status: 'needs_clarification', question: 'What exactly should the contract do?', next: 'Ask the user, then call the tool again.' };
  }
  const jobId = `job-${randomUUID()}`;
  process.stderr.write(`[pipeline] applyOutbound → RAG payload (jobId=${jobId}, chainId=${req.chainId})\n`);
  const outbound = applyOutbound({
    request_text: redactedText, extracted, spec: req.spec ?? req.custom ?? {}, leftovers: mapped?.leftovers ?? [],
  }, plan);
  const request = {
    job_id: jobId, chain_id: req.chainId, evm_version: chainProfile(req.chainId).evmVersion, ...outbound.value,
    restore: plan.restore,
  };
  try {
    // The stand-in -> real map stays here (saved with the job below); the RAG service never needs it.
    const { restore: _localOnly, ...forService } = request;
    await deps.rag.submit(forService);
  } catch (error) {
    if ((error as { code?: string }).code === 'MODEL_KEY_MISSING') {
      return { status: 'failed', code: 'MODEL_KEY_MISSING', message: (error as Error).message };
    }
    return { status: 'failed', code: 'CUSTOM_CONTRACTS_UNAVAILABLE', message: 'The custom contract service is not reachable.' };
  }
  saveJob({ id: jobId, userId: req.userId, sessionId: req.sessionId, chainId: req.chainId, status: 'queued', stage: null, failure: null, request, artifactId: null });
  return { status: 'generating', jobId, stage: 'queued', next: NEXT_GENERATING };
}

/** Polls a RAG job; on success recompiles the source here and stores a deployable artifact. */
export async function pollRagJob(input: { jobId: string; userId: string; owner: Address; turnId?: string }, deps: PipelineDeps): Promise<BuildResult> {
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
    return { status: 'generating', jobId: input.jobId, ...(remote.stage ? { stage: remote.stage } : {}),
      next: `Still working (stage: ${remote.stage ?? 'queued'}). Call this tool again right now with the same {"jobId":"${input.jobId}"}. Keep calling until it returns built or failed; do not end your turn.` };
  }
  if (remote.status === 'failed' || !remote.result) {
    saveJob({ ...job, status: 'failed', stage: remote.stage, failure: remote.failure });
    return { status: 'failed', code: `CUSTOM_${(remote.failure?.code ?? 'FAILED').toUpperCase()}`,
      message: `The custom contract did not pass ${remote.failure?.stage ?? 'its checks'}; nothing will be deployed.` };
  }

  // REDACTION (disabled): with stand-ins on, real values were put back here, locally (text only inside string
  // literals). With no restore map on the job this is a no-op, so it is safe either way.
  const restore = (job.request as { restore?: SurrogatePlan['restore'] }).restore ?? [];
  process.stderr.write(`[pipeline] restoreSource ← RAG result (jobId=${input.jobId}, surrogates=${restore.length})\n`);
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
    if (error instanceof CompileError) {
      logCompileError(error, 'core_recompile');
      return failed(new BuildError('RECOMPILE_FAILED', 'The generated contract did not compile with the pinned compiler.'));
    }
    return failed(error);
  }
  saveArtifact({
    id: artifactId, userId: input.userId, sessionId: job.sessionId, chainId: job.chainId, ownerAddress: input.owner, origin: 'rag',
    contractType: 'custom', spec: job.request, sources: { 'Rag.sol': source }, contracts: compiled,
    steps, expectations: { type: 'custom', owner: input.owner, main: steps[0]!.creates!, upgradeable: 'none', featuresOn: [], featuresOff: [] },
    reports: { ...remote.result.reports, untested_requirements: remote.result.untested_requirements, requirements_mapping: remote.result.requirements_mapping },
    createdAt: Date.now(),
    // The turn that collected the finished job is the turn whose reply reports it, so its card opens this contract.
    turnId: input.turnId ?? null,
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

/**
 * What the model may say about a custom contract before anything is deployed.
 *
 * The test and security report is NOT written by the model: core renders it from the stored report (risk.ts ->
 * /contracts/<id> -> the report card under this reply), so the numbers, the failed checks and the Slither findings
 * are always exactly what the tools produced. The model is told the headline only, so it cannot contradict the card,
 * and is forbidden from restating or summarising the results.
 */
export function riskInstruction(risk: RiskReport): string {
  const realTotal = risk.testsTotal - (risk.harnessFailures?.length ?? 0);
  return 'A full test and security report is shown to the user automatically, right under your reply, as a report card ' +
    'with a "Show code" button. Do NOT write the report yourself: do not list the tests, the failures, the Slither ' +
    'findings or the risk level, and never summarise them (your summary could contradict the card). ' +
    `For your own context only: overall risk ${risk.level}, ${risk.testsPassed} of ${realTotal} behaviour tests passed, ` +
    `${risk.testsFailed} failed, ${risk.securityFindings.length} static-analysis finding(s). ` +
    'Say in one or two short sentences that the contract was generated, tested and security-scanned, that the report ' +
    'below has the details, and that it will now be simulated and they will be asked whether to deploy it; nothing is ' +
    'deployed unless they approve.';
}

/**
 * The user-facing message stays generic (it must never carry source or names), so the compiler's own reason is
 * logged instead of dropped: without it a COMPILE_FAILED can only be diagnosed by re-running the build by hand.
 * Only the first two lines of each solc error are kept: the error and its location, never the quoted source line.
 */
function logCompileError(error: CompileError, where: string): void {
  const reasons = error.errors.slice(0, 5).map((e) => e.split('\n').slice(0, 2).join(' ').trim());
  getLogger().error({ module: 'contracts.pipeline', where, count: error.errors.length, reasons }, 'contract compilation failed');
}

function failed(error: unknown): BuildResult {
  if (error instanceof BuildError) return { status: 'failed', code: error.code, message: error.message };
  if (error instanceof CompileError) {
    logCompileError(error, 'build');
    return { status: 'failed', code: 'COMPILE_FAILED', message: 'The contract did not compile.' };
  }
  return { status: 'failed', code: 'BUILD_FAILED', message: 'The contract could not be built.' };
}
