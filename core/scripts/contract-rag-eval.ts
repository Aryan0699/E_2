// contract-rag-eval.ts
// Evaluates the custom-contract (RAG) path on eval/contract-rag-cases.json, beyond "does it compile":
//   comprehension   does a fresh LLM session extract the user's requirements (recall), without inventing (precision),
//                   and does it understand who may do what ("only X can ...")?
//   clarification   does it ask exactly when the request cannot be built without guessing?
//   --generate      submits clear cases to the RAG service: compile, static safety, Slither, behaviour tests
//                   (blind tests written by a fresh LLM session from the request + ABI only), mutation, and
//                   "helpful" = the contract passed and most requirements are proven by a test that kills a mutant.
//
//   npm run eval:rag -- [--generate] [--only id1,id2]
// Needs CONTRACT_LLM_* (or OPENAI_*); --generate also needs the RAG service (RAG_SERVICE_TOKEN/URL).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { compile } from '../src/contracts/compile.js';
import { llmFromEnv } from '../src/contracts/llm.js';
import { fillPlaceholders } from '../src/contracts/pipeline.js';
// The RAG service no longer supplies tests – we ignore its test reports.
import { extractRequirements, ragClientFromEnv, type Extracted, type RagJobStatus } from '../src/contracts/rag.js';
import { generateTestsFromLLM } from '../src/contracts/test_generator.js';
import { runGeneratedTests } from '../src/contracts/simulator.js';

interface Case {
  id: string; prompt: string; values: Record<string, string>;
  gold: { ambiguous: boolean; requirements: string[][][]; only: { role: string[]; actions: string[] }[] };
}

function matches(req: { text: string; quote: string }, groups: string[][]): boolean {
  const hay = `${req.text} ${req.quote}`.toLowerCase();
  return groups.every((group) => group.some((word) => hay.includes(word.toLowerCase())));
}

function comprehension(c: Case, ex: Extracted) {
  // A gold requirement may be captured by one extracted requirement, or split across two consecutive ones
  // (e.g. "buy" and "price" as separate items): both count as captured.
  const reqs = ex.requirements;
  const pairs = reqs.slice(1).map((r, i) => ({ text: `${reqs[i]!.text} ${r.text}`, quote: `${reqs[i]!.quote} ${r.quote}`, members: [i, i + 1] }));
  const candidates = [...reqs.map((r, i) => ({ ...r, members: [i] })), ...pairs];
  const recallHits = c.gold.requirements.filter((g) => candidates.some((r) => matches(r, g))).length;
  const supportedIdx = new Set(candidates.filter((r) => c.gold.requirements.some((g) => matches(r, g))).flatMap((r) => r.members));
  const supported = supportedIdx.size;
  const onlyHits = c.gold.only.filter((o) => ex.actors.some((a) =>
    o.role.some((role) => a.role.toLowerCase().includes(role)) &&
    (a.only ?? []).some((act) => o.actions.some((x) => act.toLowerCase().includes(x.toLowerCase()))))).length;
  return {
    recall: c.gold.requirements.length ? recallHits / c.gold.requirements.length : null,
    precision: ex.requirements.length && c.gold.requirements.length ? supported / ex.requirements.length : null,
    exclusivity: c.gold.only.length ? onlyHits / c.gold.only.length : null,
    asked: ex.ambiguities.length > 0,
  };
}

async function generate(c: Case, ex: Extracted) {
  const rag = ragClientFromEnv();
  if (!rag) return { status: 'skipped', reason: 'RAG_SERVICE_TOKEN not set' };
  const filled = fillPlaceholders({ request_text: c.prompt, extracted: ex }, c.values);
  if (filled.missing.size) return { status: 'skipped', reason: `unresolved ${[...filled.missing].join(',')}` };
  const jobId = `job-${randomUUID()}`;
  console.log(`[rag] ${c.id}: submitting job ${jobId}`);
  await rag.submit({ job_id: jobId, chain_id: 11155111, evm_version: 'cancun', request_text: filled.value.request_text, spec: {}, extracted: filled.value.extracted });
  let state: RagJobStatus;
  const deadline = Date.now() + 25 * 60_000;
  do {
    await new Promise((r) => setTimeout(r, 15_000));
    state = await rag.status(jobId);
    console.log(`[rag] ${c.id}: status=${state.status} stage=${state.stage ?? '-'}`);
  } while ((state.status === 'queued' || state.status === 'running') && Date.now() < deadline);
  console.log(`[rag] ${c.id}: finished status=${state.status}`);
  if (state.status !== 'succeeded' || !state.result) {
    if (state.failure) console.log(`[rag] ${c.id}: failure=`, JSON.stringify(state.failure));
    return { status: state.status, stage: state.failure?.stage ?? state.stage, code: state.failure?.code };
  }
  let coreCompiles = false;
  let compileResult: any = {};
  console.log(`[rag] ${c.id}: compiling generated contract...`);
  try {
    const compiled = compile({ 'Rag.sol': state.result.source }, 'cancun');
    const key = `Rag.sol:${state.result.contract_name}`;
    coreCompiles = Boolean(compiled[key]);
    compileResult = compiled[key];
  } catch { /* reported below */ }
  const total = ex.requirements.length;
  const untested = state.result.untested_requirements.length;
  const tests = state.result.reports['tests'] as { total?: number; blind_tests?: number } | undefined;

  // New LLM‑generated test flow (togglable via env flag)
  let generatedTests: any[] = [];
  let generatedResult: any = {};
  if (process.env['GENERATE_TESTS_WITH_LLM'] === 'true') {
    try {
      console.log(`[rag] ${c.id}: generating & running LLM tests...`);
      generatedTests = await generateTestsFromLLM(c.prompt, compileResult?.abi ?? []);  // ABI from core's own compile
      generatedResult = await runGeneratedTests(compileResult, generatedTests);
    } catch (e) {
      console.error('LLM test generation / simulation error:', e);
    }
  }

  return {
    status: 'succeeded',
    coreCompiles,
    tests: tests?.total ?? 0,
    blindTests: tests?.blind_tests ?? 0,
    provenRequirements: total ? (total - untested) / total : 0,
    helpful: coreCompiles && total > 0 && untested / total <= 0.25,
    llmCalls: state.result.llm_calls,
    generatedTests,
    generatedResult,
  };
}

const mean = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? (100 * v.reduce((a, b) => a + b, 0) / v.length).toFixed(0) + '%' : '-'; };

async function main() {
  const args = process.argv.slice(2);
  const doGenerate = args.includes('--generate');
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1]!.split(',') : null;
  const root = path.resolve(import.meta.dirname, '..');
  const cases = (JSON.parse(readFileSync(path.join(root, 'eval/contract-rag-cases.json'), 'utf8')) as { cases: Case[] }).cases
    .filter((c) => !only || only.includes(c.id));
  const llm = llmFromEnv();
  const rows: Record<string, unknown>[] = [];
  for (const c of cases) {
    try {
      console.log(`[eval:rag] ${c.id}: extracting requirements...`);
      const { extracted, droppedQuotes, unverifiedItems, raw } = await extractRequirements(llm, c.prompt);
      const comp = comprehension(c, extracted);
      console.log(`[eval:rag] ${c.id}: extracted (asked=${comp.asked})`);
      const row: Record<string, unknown> = {
        id: c.id, ambiguous: c.gold.ambiguous, ...comp, droppedQuotes, unverifiedItems,
        structure: { actors: extracted.actors.length, value_flows: extracted.value_flows.length, order_rules: extracted.order_rules.length },
        extracted, raw,  // raw = the model's output exactly as returned
      };
      if (doGenerate && !c.gold.ambiguous && !comp.asked) row['generation'] = await generate(c, extracted);
      rows.push(row);
      console.log(`${c.id.padEnd(18)} recall ${comp.recall?.toFixed(2) ?? ' -  '} precision ${comp.precision?.toFixed(2) ?? ' -  '} only ${comp.exclusivity?.toFixed(2) ?? ' -  '} asked ${comp.asked} actors ${extracted.actors.length} flows ${extracted.value_flows.length} unverified ${unverifiedItems} dropped ${droppedQuotes}${row['generation'] ? ` gen ${JSON.stringify(row['generation'])}` : ''}`);
    } catch (error) {
      rows.push({ id: c.id, error: error instanceof Error ? error.message : String(error) });
      console.log(`${c.id.padEnd(18)} ERROR ${error instanceof Error ? error.message : error}`);
    }
  }
  const ok = rows.filter((r) => !r['error']);
  const clear = ok.filter((r) => !r['ambiguous']);
  const amb = ok.filter((r) => r['ambiguous']);
  const gens = ok.map((r) => r['generation'] as Record<string, unknown> | undefined).filter((g): g is Record<string, unknown> => g !== undefined && g['status'] !== 'skipped');
  console.log(`\n=== RAG path (${ok.length} cases, ${rows.length - ok.length} errored) ===`);
  console.log(`comprehension: requirement recall ${mean(clear.map((r) => r['recall'] as number | null))}, precision ${mean(clear.map((r) => r['precision'] as number | null))}, "only X can" understood ${mean(clear.map((r) => r['exclusivity'] as number | null))}`);
  console.log(`clarification: asked when needed ${mean(amb.map((r) => (r['asked'] ? 1 : 0)))}, asked needlessly ${mean(clear.map((r) => (r['asked'] ? 1 : 0)))}`);
  if (gens.length) {
    console.log(`generation: succeeded ${mean(gens.map((g) => (g['status'] === 'succeeded' ? 1 : 0)))}, compiles in core ${mean(gens.map((g) => (g['coreCompiles'] ? 1 : 0)))}, requirements proven by tests ${mean(gens.map((g) => (g['provenRequirements'] as number) ?? 0))}, helpful ${mean(gens.map((g) => (g['helpful'] ? 1 : 0)))}`);
    const stages = gens.filter((g) => g['status'] !== 'succeeded').map((g) => g['stage']);
    if (stages.length) console.log(`failed at stage: ${stages.join(', ')}`);
  }
  const outDir = path.join(root, 'eval/results');
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `rag-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(rows, null, 2));
  console.log(`full results: ${file}`);
}

await main();
