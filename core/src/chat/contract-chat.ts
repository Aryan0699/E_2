// contract-chat.ts
// In-chat "Analyze a smart contract" and "Deploy a smart contract" (Smart Contract Mode).
//
// PRIVACY RULES (top priority):
//   - Pasted code goes ONLY to the compiler, the deterministic scanners and the database (contract_chat_flows). It is
//     never put in agent history and never sent to any LLM.
//   - Anything derived from the code that an LLM may see (ABI identifiers, the user's expected behaviour, the context
//     for follow-up questions) passes through the input firewall first, in THIS chat's vault, so private values become
//     placeholders and replies are rehydrated for the owner only.
//   - Constructor values and yes/no answers are handled here; they never reach an LLM.
//   - The deploy plan the user confirmed is pinned by hash; the agent's deploy tool refuses anything else, so a model
//     cannot swap or alter the contract.

import { analyzeContract, looksLikeSolidity, MAX_SOURCE_BYTES, type AnalysisResult, type LlmGuard, type Scanner } from '../contracts/analyze.js';
import { appendFlowMessage, getFlow, planHash, saveFlow, setFlowStage, type ContractFlow } from '../contracts/chat_flow_store.js';
import { classifyDeployAnswer } from '../contracts/deploy_answer.js';
import { checkIntent, type FailedCheckExplanation, type IntentReport } from '../contracts/intent.js';
import type { JsonLlm } from '../contracts/llm.js';
import { getArtifact, getLatestArtifact } from '../contracts/store.js';
import { builtContractFacts } from '../contracts/artifact_facts.js';
import { riskSummaryLines } from '../contracts/risk.js';
import { buildContract, pollRagJob, type BuildResult, type PipelineDeps } from '../contracts/pipeline.js';
import { prepareUserDeploy, type UserDeployResult } from '../contracts/user_deploy.js';

export type ContractAction = 'generate' | 'analyze' | 'deploy';

/** The fixed (non-private) request the agent receives once the user confirmed a deployment. */
export const DEPLOY_UPLOADED_TEXT = 'Deploy the contract I uploaded.';

export interface ContractChatDeps {
  readonly llm: JsonLlm | null;
  readonly scanner: Scanner | null;
  /** Firewall in this chat's vault (null = no LLM is called at all). */
  readonly guard: LlmGuard | null;
  readonly allowOnMainnet: boolean;
  /** Custom-contract generation (the "fix the contract" path). Null = fixing is unavailable. */
  readonly pipeline?: PipelineDeps | null;
  /** This chat's rehydrator: placeholder -> real value, used ONLY locally to fill the generator's stand-ins. */
  readonly restore?: (text: string) => string;
  /** Stops a long wait for the corrected contract. */
  readonly signal?: AbortSignal;
}

export interface ContractChatInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly walletAddress?: string;
  readonly walletChainId?: number;
  readonly text: string;
  readonly code?: string;
  readonly action: ContractAction;
}

/** "fix it", "okay fix the contract", "make it secure", "repair this"... */
const FIX = /\b(fix|repair|patch|harden|rewrite|regenerate)\s+(it|this|that|them|the\s+(contract|code|issues?|problems?|bugs?)|my\s+(contract|code)|everything|all)\b|\b(correct|secure|improve|clean\s*up)\s+(it|this|the\s+(contract|code))\b|\bmake\s+(it|this|the\s+(contract|code))\s+(safe|safer|secure|better|work|correct)\b|^\W*(ok(ay)?|yes|yeah|sure|please|pls|go\s+ahead|then)?[\s,]*(fix|repair|patch|regenerate)\s*(it)?\s*(please|pls|now)?[\s.!]*$/i;

/** A fix request. "is that correct?" / "is it secure?" are questions, not requests. */
export const wantsFix = (text: string): boolean => FIX.test(text.trim()) && !/^\s*(is|are|was|does|do|why|what|how)\b[^?]*\?\s*$/i.test(text);
const FIX_OFFER = 'Want me to **generate a fixed version**? Reply "fix it" (or yes). I never see your code: a new contract is written from its interface, what you expect it to do and the problems above, then tested and security-scanned before you decide anything. Or ask me questions first.';

export type ContractChatOutcome =
  /** Answered here; the agent is not involved. */
  | { readonly handled: true; readonly text: string; readonly question: boolean }
  /** The user confirmed a deployment: run the agent with DEPLOY_UPLOADED_TEXT. */
  | { readonly handled: true; readonly deploy: true; readonly text: string }
  /** Normal chat (e.g. a follow-up question); contractContext is sanitized and safe for the model. */
  | { readonly handled: false; readonly contractContext?: string };

const CODE_NOTE = 'Contract code submitted (kept private: it is never sent to the AI).';
const SKIP = /^\s*(skip|no|none|nothing|not now|later|n\/a)\s*[.!]*\s*$/i;

export async function handleContractChat(input: ContractChatInput, deps: ContractChatDeps): Promise<ContractChatOutcome> {
  const { userId, sessionId } = input;
  const code = input.code ?? (looksLikeSolidity(input.text) ? input.text : undefined);
  const say = (text: string, question = false): ContractChatOutcome => {
    appendFlowMessage(userId, sessionId, 'assistant', text);
    return { handled: true, text, question };
  };

  // 1. New code: start an Analyze or Deploy flow (Generate mode with code pasted counts as Analyze).
  if (code !== undefined) {
    appendFlowMessage(userId, sessionId, 'user', CODE_NOTE);
    if (Buffer.byteLength(code, 'utf8') > MAX_SOURCE_BYTES) return say(`The code is larger than ${MAX_SOURCE_BYTES / 1024} KB.`);
    return input.action === 'deploy' ? startDeploy(input, code, deps, say) : startAnalyze(input, code, deps, say);
  }

  const flow = getFlow(userId, sessionId);
  if (!flow) return passThrough(userId, sessionId, null);

  // 2. A flow waiting for this answer (the flow's own mode must be selected, so other chat is not captured).
  if (flow.kind === 'analyze' && flow.stage === 'awaiting_expected' && input.action === 'analyze' && !wantsFix(input.text)) {
    appendFlowMessage(userId, sessionId, 'user', input.text);
    if (SKIP.test(input.text)) {
      setFlowStage(userId, sessionId, 'done');
      return say('Okay, skipped the intent check. Ask me anything about the analysis.');
    }
    const report = await checkIntent({ source: flow.source, expected: input.text, ...(flow.contractName ? { contractName: flow.contractName } : {}) }, deps);
    const contextText = await sanitizedContext(deps.guard, flow.contextText, intentContext(report, input.text));
    const needsFix = report.status === 'checked' && (report.verdict !== 'matches' || (report.failedChecks?.length ?? 0) > 0);
    saveFlow({ ...flow, stage: needsFix ? 'offer_fix' : 'done', contextText });
    return say(`${formatIntent(report)}\n\n${needsFix ? FIX_OFFER : 'You can ask me any questions about these results, or say "fix it" for a regenerated version.'}`, needsFix);
  }
  if (flow.kind === 'deploy' && flow.stage === 'awaiting_args' && input.action === 'deploy') {
    appendFlowMessage(userId, sessionId, 'user', input.text);
    if (SKIP.test(input.text)) {
      setFlowStage(userId, sessionId, 'done');
      return say('Okay, nothing was deployed.');
    }
    return continueDeploy(input, flow, parseArgs(input.text), deps, say);
  }
  // Fix: an explicit request ("okay fix the contract") at any point after an analysis, or yes to the offer.
  if (flow.kind === 'analyze' && flow.stage === 'fixing') {
    appendFlowMessage(userId, sessionId, 'user', input.text);
    return awaitFix(input, flow, deps, say);
  }
  if (flow.kind === 'analyze' && (flow.stage === 'offer_fix' || flow.stage === 'done' || flow.stage === 'awaiting_expected')) {
    const offerAnswer = flow.stage === 'offer_fix' ? classifyDeployAnswer(input.text) : null;
    if (wantsFix(input.text) || offerAnswer === 'yes') {
      appendFlowMessage(userId, sessionId, 'user', input.text);
      return startFix(input, flow, deps, say);
    }
    if (offerAnswer === 'no') {
      appendFlowMessage(userId, sessionId, 'user', input.text);
      setFlowStage(userId, sessionId, 'done');
      return say('Okay, no fix. Ask me anything about the analysis.');
    }
  }
  if (flow.kind === 'deploy' && flow.stage === 'awaiting_confirm') {
    const answer = classifyDeployAnswer(input.text);
    if (answer === 'yes') {
      appendFlowMessage(userId, sessionId, 'user', input.text);
      // Re-check the stored plan before handing over: it must still be exactly what the user saw.
      const artifact = flow.artifactId ? getArtifact(flow.artifactId, userId) : null;
      if (!artifact || (artifact.origin !== 'user' && artifact.origin !== 'rag') || planHash(artifact.steps) !== flow.codeHash) {
        setFlowStage(userId, sessionId, 'done');
        return say('The checked contract could not be verified, so nothing was deployed. Please paste the code again.');
      }
      setFlowStage(userId, sessionId, 'confirmed');
      return { handled: true, deploy: true, text: DEPLOY_UPLOADED_TEXT };
    }
    if (answer === 'no') {
      appendFlowMessage(userId, sessionId, 'user', input.text);
      setFlowStage(userId, sessionId, 'done');
      return say('Okay, nothing was deployed. Ask me anything about the contract.');
    }
  }
  // 3. Anything else is normal chat, with the sanitized description so the user can ask about it.
  return passThrough(userId, sessionId, flow);
}

/**
 * Nothing to answer here, so the agent takes the turn. It is given the sanitized description of a contract the user
 * analyzed or uploaded when there is one, and otherwise the facts of the contract this chat BUILT, so that follow-up
 * questions about a generated contract ("who is the owner?", "what address did you pass as defaultAdmin?") can be
 * answered from the build instead of failing or being guessed.
 */
function passThrough(userId: string, sessionId: string, flow: ContractFlow | null): ContractChatOutcome {
  if (flow?.contextText) return { handled: false, contractContext: flow.contextText };
  // Extra context must never cost the user their turn: without it the agent simply answers with less to go on.
  let facts: string | null = null;
  try {
    const built = getLatestArtifact(userId, sessionId);
    facts = built ? builtContractFacts(built) : null;
  } catch { facts = null; }
  return { handled: false, ...(facts ? { contractContext: facts } : {}) };
}

// ------------------------------------------------------------------ analyze

async function startAnalyze(input: ContractChatInput, source: string, deps: ContractChatDeps, say: (t: string, q?: boolean) => ContractChatOutcome) {
  const analysis = await analyzeContract({ source }, deps);
  if (analysis.status !== 'analyzed') return say(formatFailure(analysis));
  const contextText = await sanitizedContext(deps.guard, null, analysisContext(analysis, 'analyze'));
  saveFlow({ sessionId: input.sessionId, userId: input.userId, kind: 'analyze', stage: 'awaiting_expected', source,
    contractName: analysis.contractName ?? null, artifactId: null, codeHash: null, contextText });
  return say(`${formatAnalysis(analysis)}\n\n**What is this contract expected to do?** Describe who can do what, where funds go and any limits, and I will check the contract matches (your code is still never sent to the AI). Reply "skip" to skip.`, true);
}

// ------------------------------------------------------------------ deploy

async function startDeploy(input: ContractChatInput, source: string, deps: ContractChatDeps, say: (t: string, q?: boolean) => ContractChatOutcome) {
  const base: ContractFlow = { sessionId: input.sessionId, userId: input.userId, kind: 'deploy', stage: 'done', source,
    contractName: null, artifactId: null, codeHash: null, contextText: null };
  return continueDeploy(input, base, undefined, deps, say);
}

async function continueDeploy(input: ContractChatInput, flow: ContractFlow, args: unknown[] | undefined, deps: ContractChatDeps, say: (t: string, q?: boolean) => ContractChatOutcome) {
  if (!input.walletAddress || input.walletChainId === undefined) {
    saveFlow({ ...flow, stage: 'done' });
    return say('Connect your wallet first: the contract is deployed from, and owned by, your connected wallet.');
  }
  const r = await prepareUserDeploy({
    source: flow.source, ...(flow.contractName ? { contractName: flow.contractName } : {}), ...(args ? { constructorArgs: args } : {}),
    chainId: input.walletChainId, owner: input.walletAddress as `0x${string}`, userId: input.userId, sessionId: input.sessionId,
  }, deps);
  const contractName = r.contractName ?? flow.contractName;
  const contextText = r.analysis?.status === 'analyzed' ? await sanitizedContext(deps.guard, null, analysisContext(r.analysis, 'deploy', r)) : flow.contextText;
  if (r.status === 'needs_args') {
    saveFlow({ ...flow, stage: 'awaiting_args', contractName, contextText });
    const list = (r.constructorInputs ?? []).map((p, i) => `${i + 1}. ${p.name || `value ${i + 1}`} (${p.type})`).join('\n');
    return say(`${formatDeploySummary(r)}\n\n${r.message ?? ''}\n**Send the constructor values in order, separated by commas** (use "me" for your wallet address, whole numbers in the smallest unit such as wei, JSON for arrays):\n${list}\nReply "skip" to stop.`, true);
  }
  if (r.status !== 'ready' || !r.artifactId) {
    saveFlow({ ...flow, stage: 'done', contractName, contextText });
    return say(r.analysis && r.status === 'compile_failed' ? formatFailure(r.analysis) : `${r.analysis?.status === 'analyzed' ? `${formatDeploySummary(r)}\n\n` : ''}${r.message ?? 'The contract could not be prepared.'}`);
  }
  const artifact = getArtifact(r.artifactId, input.userId);
  if (!artifact) return say('The contract could not be prepared.');
  saveFlow({ ...flow, stage: 'awaiting_confirm', contractName, artifactId: r.artifactId, codeHash: planHash(artifact.steps), contextText });
  const high = (r.failedChecks ?? []).some((c) => c.impact === 'High');
  return say(`${formatDeploySummary(r)}\n\n**Do you want to deploy this contract now?**${high ? ' High-risk checks failed (see above); deploying is not recommended.' : ''} Reply yes to simulate it and send it for your approval in Activity, or no to stop. You can also ask me questions first.`, true);
}

/** "me, 1000, \"My Token\", [1,2]" -> values. Commas inside quotes or brackets do not split. */
export function parseArgs(text: string): unknown[] {
  const t = text.trim();
  if (t.startsWith('[') && t.endsWith(']')) {
    try { const v = JSON.parse(t); if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))); } catch { /* fall through */ }
  }
  const out: string[] = [];
  let cur = '', depth = 0, quote: string | null = null;
  for (const ch of t) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() || out.length) out.push(cur.trim());
  return out;
}

// ------------------------------------------------------------------ context for follow-up questions (LLM-safe)

/** Plain description of the contract for the agent. Never code. Sanitized by the firewall before storing. */
function analysisContext(a: AnalysisResult, kind: 'analyze' | 'deploy', d?: UserDeployResult): string {
  const lines = [
    `The user ${kind === 'deploy' ? 'uploaded their own contract to deploy' : 'asked to analyze a contract'} (you never see its source code; answer only from this description).`,
    `Contract: ${a.contractName}. Standards detected from its interface: ${(a.standards ?? []).join(', ') || 'none'}.`,
    `Risk level from automated checks: ${a.risk?.level}.`,
    ...(a.facts ?? []).map((f) => `Fact: ${f}`),
  ];
  if (a.summary) {
    lines.push(`Overview: ${a.summary.overview}`);
    for (const f of a.summary.functions) lines.push(`Function ${f.signature} [${f.mutability}]: ${f.what} Access: ${f.access}.`);
  }
  lines.push(...failedChecksContext(d?.failedChecks ?? []));
  for (const w of d?.warnings ?? []) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}

function intentContext(r: IntentReport, expected?: string): string {
  const lines = [`Intent check verdict: ${r.verdict ?? 'unclear'}. ${r.summary ?? ''}`];
  if (expected) lines.push(`User's expected behaviour: ${expected}`);
  for (const c of r.checks ?? []) lines.push(`Expectation "${c.expected}": ${c.result}. Found: ${c.observed}`);
  for (const u of r.unexpected ?? []) lines.push(`Not mentioned by the user: ${u}`);
  lines.push(...failedChecksContext(r.failedChecks ?? []));
  return lines.join('\n');
}

const failedChecksContext = (checks: readonly FailedCheckExplanation[]) =>
  checks.map((c) => `Failed security check [${c.impact}]: ${c.whatItChecks} Expected: ${c.expected} Actual: ${c.actual} Threat: ${c.whyThreat}`);

/**
 * Runs the description through the firewall (this chat's vault) and returns the sanitized text. Without a firewall,
 * or if it blocks, only our own fixed-vocabulary lines (scores and check explanations) are kept.
 */
async function sanitizedContext(guard: LlmGuard | null, previous: string | null, raw: string): Promise<string | null> {
  const text = previous ? `${previous}\n${raw}` : raw;
  const safe = () => text.split('\n').filter((l) => /^(Risk level|Failed security check|Intent check verdict)/.test(l)).join('\n') || null;
  if (!guard) return safe();
  try {
    const g = await guard.protect(text.slice(0, 12_000));
    return g ? g.text : safe();
  } catch {
    return safe();
  }
}

// ------------------------------------------------------------------ formatting (for the user only)

function formatFailure(a: AnalysisResult): string {
  if (a.status === 'compile_failed') return `**The code does not compile.** ${a.message ?? ''}\n\n${(a.compileErrors ?? []).map((e) => `- ${e}`).join('\n')}`;
  return a.message ?? 'The code could not be analyzed.';
}

function formatChecks(checks: readonly FailedCheckExplanation[]): string {
  if (checks.length === 0) return 'No High or Medium security checks failed (automated checks are not an audit).';
  return `**${checks.length} security check${checks.length > 1 ? 's' : ''} failed** (scanners can report false positives):\n` + checks.map((c) =>
    `- **[${c.impact} risk] ${c.whatItChecks}**\n  - Expected: ${c.expected}\n  - What this contract does: ${c.actual}\n  - Why this is a threat: ${c.whyThreat}`).join('\n');
}

function formatAnalysis(a: AnalysisResult): string {
  const s = a.summary;
  const parts = [
    `**${a.contractName}: ${a.risk?.level} risk**. Compiled and security-scanned; this is an estimate, not an audit.`,
    s ? `${s.overview}${s.source === 'deterministic' ? ' (rule-based summary; the AI summary was unavailable)' : ''}` : '',
    (a.standards?.length ?? 0) > 0 ? `Detected standards: ${a.standards!.join(', ')}.` : '',
    s?.cautions.length ? `**Cautions**\n${s.cautions.map((c) => `- ${c}`).join('\n')}` : '',
    formatChecks(explainOf(a)),
    s ? `**Functions**\n${s.functions.map((f) => `- \`${f.signature}\` [${f.mutability}]: ${f.what} Who can call: ${f.access}.`).join('\n')}` : '',
  ];
  return parts.filter(Boolean).join('\n\n');
}

function formatDeploySummary(r: UserDeployResult): string {
  const a = r.analysis;
  if (!a || a.status !== 'analyzed') return '';
  return [
    `**${a.contractName}: ${a.risk?.level} risk**. This is your own unaudited code; this is an estimate from automated checks.`,
    a.summary?.overview ?? '',
    a.summary?.cautions.length ? `**Cautions**\n${a.summary.cautions.map((c) => `- ${c}`).join('\n')}` : '',
    formatChecks(r.failedChecks ?? []),
    ...(r.warnings ?? []).map((w) => `**Warning:** ${w}`),
  ].filter(Boolean).join('\n\n');
}

const VERDICT: Record<string, string> = {
  matches: 'The contract matches what you expect',
  partially_matches: 'The contract only partly matches what you expect',
  does_not_match: 'The contract does NOT match what you expect',
  unclear: 'Your expectations could not be confirmed from the contract\'s interface',
};

function formatIntent(r: IntentReport): string {
  if (r.status !== 'checked') return r.message ?? 'The intent check could not run.';
  const checks = (r.checks ?? []).map((c) => `- ${c.result === 'pass' ? '✔' : c.result === 'fail' ? '✖' : '?'} ${c.expected}\n  - Found: ${c.observed}${c.result !== 'pass' && c.whyItMatters ? `\n  - Why it matters: ${c.whyItMatters}` : ''}`).join('\n');
  return [
    `**${VERDICT[r.verdict ?? 'unclear']}.** ${r.summary ?? ''}`,
    checks,
    (r.unexpected?.length ?? 0) > 0 ? `**Things it can do that you did not mention**\n${r.unexpected!.map((u) => `- ${u}`).join('\n')}` : '',
    formatChecks(r.failedChecks ?? []),
  ].filter(Boolean).join('\n\n');
}

// explainFindings lives in intent.ts; imported lazily to keep this file's imports readable.
import { explainFindings } from '../contracts/intent.js';
const explainOf = (a: AnalysisResult) => explainFindings(a.findings ?? []);

// ------------------------------------------------------------------ fix (regenerate; the code is never shown to an LLM)

const FIX_WAIT_MS = 9 * 60_000;
type Say = (t: string, q?: boolean) => ContractChatOutcome;

/**
 * Starts generating a corrected contract with the custom pipeline. Its input is ONLY the firewall-sanitized description
 * (interface, expected behaviour, failed checks): never the code. Real values for its placeholders are looked up
 * locally and become neutral stand-ins before the generator sees anything (surrogates.ts).
 */
async function startFix(input: ContractChatInput, flow: ContractFlow, deps: ContractChatDeps, say: Say) {
  if (!deps.pipeline) return say('Generating a fixed contract is not configured on this server.');
  if (!input.walletAddress || input.walletChainId === undefined) return say('Connect your wallet first: the fixed contract is owned by your connected wallet.');
  if (!flow.contextText) return say('There is not enough privacy-safe information about this contract to regenerate it. Please run the analysis again.');
  const request = [
    'Write a NEW, secure smart contract that replaces an existing one the user analyzed. It must:',
    '- provide the same public functions and events as the existing contract (listed below) wherever they are safe;',
    "- do what the user expects (the user's expected behaviour and intent-check results below);",
    '- avoid every failed security check listed below;',
    '- take the owner as its only constructor parameter (never msg.sender or tx.origin for ownership).',
    'Description of the existing contract:',
    flow.contextText,
  ].join('\n');
  // Placeholder -> real value, locally only (the generator gets neutral stand-ins for them).
  const placeholderValues: Record<string, string> = {};
  for (const token of new Set(request.match(/<[A-Za-z_]+\d+>/g) ?? [])) {
    const real = deps.restore?.(token);
    if (real && real !== token) placeholderValues[token] = real;
  }
  // Reuse the name only if it survived the firewall unchanged (i.e. it is not private); otherwise a neutral one.
  const name = flow.contractName && /^[A-Za-z_]\w{0,40}$/.test(flow.contractName) && flow.contextText.includes(flow.contractName)
    ? `${flow.contractName}Fixed` : 'FixedContract';
  const result = await buildContract({
    mode: 'llm_judge', tool: 'custom', chainId: input.walletChainId, owner: input.walletAddress as `0x${string}`, userId: input.userId,
    sessionId: input.sessionId, userText: request, custom: { name, description: request }, placeholderValues,
  }, deps.pipeline);
  return afterBuild(input, flow, result, deps, say);
}

async function awaitFix(input: ContractChatInput, flow: ContractFlow, deps: ContractChatDeps, say: Say) {
  if (!deps.pipeline || !flow.jobId || !input.walletAddress) return say('The fix could not be resumed. Say "fix it" to start again.');
  const result = await pollRagJob({ jobId: flow.jobId, userId: input.userId, owner: input.walletAddress as `0x${string}` }, deps.pipeline);
  return afterBuild(input, flow, result, deps, say);
}

async function afterBuild(input: ContractChatInput, flow: ContractFlow, first: BuildResult, deps: ContractChatDeps, say: Say) {
  let result = first;
  const deadline = Date.now() + FIX_WAIT_MS;
  // Wait here for the generator (each poll waits up to pollWaitMs) until it is done, stopped, or out of time.
  while (result.status === 'generating' && Date.now() < deadline && !deps.signal?.aborted && deps.pipeline) {
    saveFlow({ ...flow, stage: 'fixing', jobId: result.jobId });
    result = await pollRagJob({ jobId: result.jobId, userId: input.userId, owner: input.walletAddress as `0x${string}` }, deps.pipeline);
  }
  switch (result.status) {
    case 'generating':
      saveFlow({ ...flow, stage: 'fixing', jobId: result.jobId });
      return say('The fixed contract is still being generated and tested (this can take several minutes). Send any message in Analyze mode to check on it.');
    case 'needs_clarification':
      saveFlow({ ...flow, stage: 'offer_fix', jobId: null });
      return say(`Before I can generate the fix: ${result.question}\n\nAnswer by describing what the contract should do, then say "fix it" again.`, true);
    case 'needs_fix':
    case 'failed': {
      saveFlow({ ...flow, stage: 'offer_fix', jobId: null });
      const why = result.status === 'failed' ? result.message : result.problems.join(' ');
      return say(`The fixed contract could not be generated: ${why} Nothing will be deployed. Say "fix it" to try again.`);
    }
    case 'built': {
      const artifact = getArtifact(result.artifactId, input.userId);
      if (!artifact) return say('The fixed contract could not be found.');
      const risk = result.risk;
      const lines = [
        '**A fixed version was generated.** It is new, AI-generated code written from the description of your contract (the AI never saw your code), then compiled, tested and security-scanned here. It is not an audit.',
        risk ? riskSummaryLines(risk).map((l) => `- ${l}`).join('\n') : '',
        'Open **Show code** on the report card below this reply to read the fixed code before deciding.',
      ].filter(Boolean).join('\n\n');
      const fixContext = `A fixed version of the analyzed contract was generated (new AI-generated code).${risk ? ` Overall risk: ${risk.level}; ${risk.testsPassed}/${risk.testsTotal - (risk.harnessFailures?.length ?? 0)} tests passed${risk.harnessFailures?.length ? `; ${risk.harnessFailures.length} test(s) broke in their own setup (test problem, NOT a vulnerability)` : ''}.` : ''}`;
      saveFlow({ ...flow, kind: 'deploy', stage: 'awaiting_confirm', jobId: null, artifactId: artifact.id, codeHash: planHash(artifact.steps),
        contextText: `${flow.contextText ?? ''}\n${fixContext}` });
      return say(`${lines}\n\n**Do you want to deploy the fixed contract now?** Reply yes to simulate it and send it for your approval in Activity, or no to stop.`, true);
    }
  }
}
