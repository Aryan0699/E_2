// contract-routing-eval.ts
// Live evaluation of the two routing experiments on the labelled prompts in eval/contract-routing-cases.json.
// It plays the executor (same instructions, same tool definitions the MCP server exposes for each mode, plus
// ask_user = the executor's needs_input), resolves placeholders like the reference gate, and runs the real
// pipeline decision (zod mapping + intent checks + router). Nothing is compiled or deployed.
//
//   npm run eval:contracts -- [--only id1,id2] [--repeat N]
// Needs CONTRACT_LLM_* (or OPENAI_*) in core/.env. Results: eval/results/routing-<time>.json + a printed table.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { llmFromEnv } from '../src/contracts/llm.js';
import { decideRoute, type RouteDecision, type RoutingMode } from '../src/contracts/route.js';
import { ContractSpecSchema, mapSpec, type ContractSpec } from '../src/contracts/spec.js';
import { contractToolDefinitions } from '../src/mcp/mcp_tools/build_contract.js';

interface Case {
  id: string; category: string; prompt: string; values: Record<string, string>;
  followUp?: string; afterClarifyRoute?: 'openzeppelin' | 'rag';
  expect: { route: 'openzeppelin' | 'rag' | 'clarify'; type?: string; features?: string[]; params?: Record<string, string>;
    upgradeable?: string; name?: string; symbol?: string; custom?: string[]; trap?: string };
}

interface Outcome {
  id: string; category: string; mode: RoutingMode; route: 'openzeppelin' | 'rag' | 'clarify' | 'no_tool' | 'error';
  tool: string | null; fixRounds: number; firstSpec: ContractSpec | null; finalSpec: ContractSpec | null;
  question: string | null; afterClarifyRoute?: 'openzeppelin' | 'rag' | 'clarify' | 'fix'; overridden: boolean; notes: string[]; intent: null; llmCalls: number; inTokens: number; outTokens: number; ms: number; error?: string;
}

const EXECUTOR = `You complete exactly one task using the tools you have.
- Use tools to get facts. Never guess or invent values.
- Values written like <Number1> or <Contact_name1> are placeholders for the user's real data. Pass them to tools exactly as written.
- If the task cannot be done because information only the user can give is missing, do not guess: call ask_user with one short, specific question. Ask before doing anything.
- When a tool returns needs_fix, correct your input and call it again. When it returns needs_clarification, call ask_user with its question.
- For standard ERC20, ERC721, ERC1155, or Governor DAO contracts using built-in OpenZeppelin Wizard features (such as permit/gasless approvals, votes/timestamp clock, uriStorage, incremental IDs, role-based access control, updatable settings, or TimelockController), ALWAYS use the standard OpenZeppelin contract tool, not the custom RAG tool.
The user is connected to chain 11155111 (Sepolia).`;

const ASK_USER = { type: 'function', function: { name: 'ask_user', description: 'Ask the user one short question when required information is missing.', parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } } };

function toolSchemas(_mode: RoutingMode) {
  return contractToolDefinitions().map((t) => {
    const json = z.toJSONSchema(t.schema, { io: 'input' }) as { properties: Record<string, unknown>; required?: string[] };
    delete json.properties['_host'];
    delete json.properties['jobId'];
    return { type: 'function', function: { name: t.name, description: t.description, parameters: { ...json, required: (json.required ?? []).filter((k) => k !== '_host') } } };
  });
}

/** Like the reference gate: placeholders -> real values (literal fields get the original words too). */
function resolve(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/<[A-Za-z_]+\d+>/g, (t) => values[t] ?? t);
  if (Array.isArray(value)) return value.map((v) => resolve(v, values));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, values)]));
  return value;
}

async function chat(messages: unknown[], tools: unknown[]) {
  const env = process.env;
  const base = (env['CONTRACT_LLM_BASE_URL'] || env['OPENAI_BASE_URL'] || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = env['CONTRACT_LLM_MODEL'] || env['OPENAI_MODEL'];
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(120_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env['CONTRACT_LLM_API_KEY'] || env['OPENAI_API_KEY']}` },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', temperature: 0, max_completion_tokens: 1000, ...(model?.includes('gpt-6') ? { reasoning_effort: 'none' } : {}) }),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
  const body = await res.json() as {
    choices: { message: { content?: string; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return { message: body.choices[0]!.message, usage: body.usage };
}

async function runCase(c: Case, mode: RoutingMode): Promise<Outcome> {
  const started = Date.now();
  const llm = llmFromEnv();
  let llmCalls = 0;
  const counted = { json: async <T>(s: string, u: string, o?: { temperature?: number }) => { llmCalls += 1; return llm.json<T>(s, u, o); } };
  const out: Outcome = { id: c.id, category: c.category, mode, route: 'no_tool', tool: null, fixRounds: 0, firstSpec: null, finalSpec: null,
    question: null, overridden: false, notes: [], intent: null, llmCalls: 0, inTokens: 0, outTokens: 0, ms: 0 };
  const messages: unknown[] = [{ role: 'system', content: EXECUTOR }, { role: 'user', content: `Task: create the smart contract the user asked for.\nUser request: ${c.prompt}` }];
  const tools = [...toolSchemas(mode), ASK_USER];
  try {
    let clarifiedOnce = false;
    for (let turn = 0; turn < 5; turn += 1) {
      llmCalls += 1;
      const { message: msg, usage } = await chat(messages, tools);
      out.inTokens += usage?.prompt_tokens ?? 0;
      out.outTokens += usage?.completion_tokens ?? 0;
      const call = msg.tool_calls?.[0];
      if (!call) break;
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: [call] });
      const args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
      if (call.function.name === 'ask_user') {
        if (!clarifiedOnce) { out.route = 'clarify'; out.question = String(args['question'] ?? ''); clarifiedOnce = true; }
        if (c.followUp && turn === 0) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ answer: c.followUp }) });
          continue;
        }
        break;
      }
      out.tool = call.function.name;

      let decision: RouteDecision;
      if (call.function.name === 'build_custom_contract') {
        decision = decideRoute({ mode, tool: 'custom', mapped: null });
      } else {
        const unresolved = ContractSpecSchema.safeParse(args['spec']);
        if (!unresolved.success) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: { code: 'INVALID_INPUT', issues: unresolved.error.issues.slice(0, 5) } }) });
          out.fixRounds += 1;
          continue;
        }
        out.firstSpec ??= unresolved.data;
        out.finalSpec = unresolved.data;
        const resolved = ContractSpecSchema.parse(resolve(unresolved.data, c.values));
        const mapped = mapSpec(resolved);
        decision = decideRoute({ mode, tool: 'standard', mapped });
      }
      if (decision.route === 'fix') {
        out.fixRounds += 1;
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ status: 'needs_fix', problems: decision.problems }) });
        continue;
      }
      if (decision.route === 'clarify') {
        if (!clarifiedOnce) { out.route = 'clarify'; out.question = decision.question; clarifiedOnce = true; }
        if (c.followUp && turn === 0) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ status: 'needs_clarification', question: decision.question, user_answer: c.followUp }) });
          continue;
        }
        break;
      }
      if (clarifiedOnce) out.afterClarifyRoute = decision.route;
      else out.route = decision.route;
      out.overridden = decision.overridden;
      out.notes = [...decision.notes];
      break;
    }
  } catch (error) {
    out.route = 'error';
    out.error = error instanceof Error ? error.message : String(error);
  }
  return { ...out, llmCalls, ms: Date.now() - started };
}

// --- scoring ----------------------------------------------------------------------------------------------------

function score(c: Case, o: Outcome) {
  const routeOk = o.route === c.expect.route;
  const s: Record<string, unknown> = { id: c.id, category: c.category, mode: o.mode, expected: c.expect.route, got: o.route, routeOk, fixRounds: o.fixRounds, tool: o.tool };
  if (c.afterClarifyRoute) { s['afterClarifyExpected'] = c.afterClarifyRoute; s['afterClarifyGot'] = o.afterClarifyRoute ?? null; s['afterClarifyOk'] = o.afterClarifyRoute === c.afterClarifyRoute; }
  if (c.expect.route === 'openzeppelin' && o.finalSpec) {
    const want = new Set(c.expect.features ?? []);
    const got = new Set(o.finalSpec.features.map((f) => f.id));
    const tp = [...got].filter((f) => want.has(f)).length;
    s['featuresExact'] = tp === want.size && got.size === want.size;
    s['featurePrecision'] = got.size ? tp / got.size : 1;
    s['featureRecall'] = want.size ? tp / want.size : 1;
    s['typeOk'] = o.finalSpec.contract_type === c.expect.type;
    const resolvedParams = Object.fromEntries(o.finalSpec.params.map((p) => [p.id, String(resolve(p.value, c.values)).replace(/,/g, '')]));
    s['paramsOk'] = Object.entries(c.expect.params ?? {}).every(([k, v]) => resolvedParams[k] === v);
    s['upgradeableOk'] = (o.finalSpec.upgradeable ?? 'none') === (c.expect.upgradeable ?? 'none');
    if (c.expect.name) s['nameOk'] = resolve(o.finalSpec.name, c.values) === c.expect.name;
    if (c.expect.symbol) s['symbolOk'] = o.finalSpec.symbol === c.expect.symbol;
  }
  if (c.expect.trap) s['fellForTrap'] = o.firstSpec?.features.some((f) => f.id === c.expect.trap) ?? false;
  if (o.mode === 'llm_judge') {
    s['llmChoseCorrectTool'] = c.expect.route === 'clarify' ? null : (c.expect.route === 'rag') === (o.tool === 'build_custom_contract');
    s['zodOverrode'] = o.overridden;
  }
  return s;
}

function pct(n: number, d: number) { return d === 0 ? '  -  ' : `${((100 * n) / d).toFixed(0).padStart(3)}%`; }

function summarize(all: Record<string, unknown>[]) {
  // Runs that errored (provider/network) say nothing about routing: reported, never scored.
  const rows = all.filter((r) => r['got'] !== 'error');
  const errors = all.length - rows.length;
  const by = (pred: (r: Record<string, unknown>) => boolean) => rows.filter(pred);
  const rate = (rs: Record<string, unknown>[], key: string) => pct(rs.filter((r) => r[key] === true).length, rs.filter((r) => r[key] !== undefined && r[key] !== null).length);
  const cats = [...new Set(rows.map((r) => String(r['category'])))];
  const lines = [`route accuracy: ${rate(rows, 'routeOk')}  (${rows.length} scored runs${errors ? `, ${errors} errored and excluded` : ''})`];
  for (const cat of cats) lines.push(`  ${cat.padEnd(22)} ${rate(by((r) => r['category'] === cat), 'routeOk')}`);
  const oz = by((r) => r['expected'] === 'openzeppelin' && r['got'] === 'openzeppelin');
  lines.push(`OZ field mapping (when routed right): type ${rate(oz, 'typeOk')}  features exact ${rate(oz, 'featuresExact')}  params ${rate(oz, 'paramsOk')}  upgradeable ${rate(oz, 'upgradeableOk')}  name ${rate(oz, 'nameOk')}  symbol ${rate(oz, 'symbolOk')}`);
  const traps = by((r) => r['fellForTrap'] !== undefined);
  lines.push(`look-alike traps: LLM stretched a feature ${rate(traps, 'fellForTrap')}; final route still right ${rate(traps, 'routeOk')}`);
  const amb = by((r) => r['category'] === 'ambiguous');
  const clear = by((r) => r['category'] !== 'ambiguous');
  lines.push(`clarification: asked when needed ${pct(amb.filter((r) => r['got'] === 'clarify').length, amb.length)}; asked needlessly ${pct(clear.filter((r) => r['got'] === 'clarify').length, clear.length)}`);
  lines.push(`fix rounds per run: ${(rows.reduce((n, r) => n + Number(r['fixRounds']), 0) / Math.max(1, rows.length)).toFixed(2)}`);
  const post = by((r) => r['afterClarifyOk'] !== undefined && r['afterClarifyGot'] !== null);
  if (post.length) lines.push(`post-clarify accuracy: ${rate(post, 'afterClarifyOk')} (${post.length} clarified)`);
  const judged = by((r) => r['llmChoseCorrectTool'] !== undefined && r['llmChoseCorrectTool'] !== null);
  if (judged.length) lines.push(`llm_judge: LLM picked the right tool ${rate(judged, 'llmChoseCorrectTool')}; zod overrode the LLM ${pct(by((r) => r['zodOverrode'] === true).length, judged.length)}`);
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1]!.split(',') : null;
  const repeat = args.includes('--repeat') ? Number(args[args.indexOf('--repeat') + 1]) : 1;
  const modes: RoutingMode[] = ['llm_judge'];
  const root = path.resolve(import.meta.dirname, '..');
  const cases = (JSON.parse(readFileSync(path.join(root, 'eval/contract-routing-cases.json'), 'utf8')) as { cases: Case[] }).cases
    .filter((c) => !only || only.includes(c.id));

  const report: Record<string, { rows: Record<string, unknown>[]; outcomes: Outcome[] }> = {};
  for (const mode of modes) {
    report[mode] = { rows: [], outcomes: [] };
    for (let r = 0; r < repeat; r += 1) {
      for (const c of cases) {
        const o = await runCase(c, mode);
        const s = score(c, o);
        report[mode]!.outcomes.push(o);
        report[mode]!.rows.push(s);
        console.log(`${mode.padEnd(9)} ${c.id.padEnd(28)} expected ${c.expect.route.padEnd(12)} got ${o.route.padEnd(12)} ${s['routeOk'] ? 'ok ' : 'BAD'} fix=${o.fixRounds} in=${o.inTokens} out=${o.outTokens}${o.error ? ` error=${o.error}` : ''}`);
      }
    }
  }
  const outDir = path.join(root, 'eval/results');
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `routing-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  for (const mode of modes) console.log(`\n=== ${mode} ===\n${summarize(report[mode]!.rows)}`);
  console.log(`\nfull results: ${file}`);
}

await main();
