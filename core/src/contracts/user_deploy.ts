// user_deploy.ts
// "Deploy my own contract": security-check code the USER supplies, then store it as a deployable artifact in their chat
// so the normal path deploys it (deploy_built_contract -> simulation -> intent review -> the user's approval).
//
// The code is compiled with the chain's pinned toolchain, scanned (analyze.ts) and never sent to an LLM. Deployment
// goes through the same CREATE2 factory as generated contracts, so msg.sender in the constructor is the FACTORY: that
// is reported up front (the simulator's owner check would also catch it).

import { randomUUID } from 'node:crypto';

import { encodeDeployData, getAddress, getContractAddress, isAddress, isHex, type Abi, type AbiParameter, type Address, type Hex } from 'viem';

import { analyzeContract, type AnalysisResult, type LlmGuard, type Scanner } from './analyze.js';
import { chainProfile, saltFor, type PlannedStep } from './build.js';
import { compile, CompileError } from './compile.js';
import { explainFindings, type FailedCheckExplanation } from './intent.js';
import type { JsonLlm } from './llm.js';
import { saveArtifact } from './store.js';
import { CREATE2_FACTORY_ADDRESS } from '../domain/execution-intent.js';

/** contract_artifacts.contract_type for code the user pasted (always stored with origin 'user'). */
export const USER_SUPPLIED = 'user_supplied';

export interface ConstructorInput { readonly name: string; readonly type: string }

export interface UserDeployResult {
  readonly status: 'ready' | 'needs_args' | 'compile_failed' | 'invalid' | 'blocked';
  readonly artifactId?: string;
  readonly contractName?: string;
  readonly analysis?: AnalysisResult;
  readonly failedChecks?: readonly FailedCheckExplanation[];
  readonly constructorInputs?: readonly ConstructorInput[];
  readonly warnings?: readonly string[];
  readonly message?: string;
}

class ArgError extends Error {}

export const OWNER_FIX_MSG_SENDER =
  'Not deployed: the contract sets something (usually its owner) from msg.sender while it is being created. Deployments here go through a ' +
  'deployment factory, so msg.sender would be the factory and you would never control the contract. Fix: take the owner as a constructor ' +
  'parameter, e.g. `constructor(address initialOwner) Ownable(initialOwner) { ... }` (or set owner = initialOwner), then paste the code ' +
  'again; we fill initialOwner with your wallet. Do not use tx.origin instead: it lets phishing contracts act as you.';
export const OWNER_FIX_TX_ORIGIN =
  'Not deployed: the contract uses tx.origin while it is being created (usually to set the owner). tx.origin is unsafe for ownership: ' +
  'any contract you interact with later can act as you. Fix: take the owner as a constructor parameter, e.g. ' +
  '`constructor(address initialOwner) Ownable(initialOwner) { ... }`, then paste the code again; we fill initialOwner with your wallet.';

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');

/**
 * Local check (no LLM, no scanner needed) for msg.sender / tx.origin used while the contract is created: in a
 * constructor (header, e.g. Ownable(msg.sender), or body) or in a state-variable initializer.
 */
export function constructionTimeSender(source: string): 'msg.sender' | 'tx.origin' | null {
  const code = stripComments(source);
  const parts: string[] = [];
  const ctor = /\bconstructor\s*\(/g;
  for (let m = ctor.exec(code); m; m = ctor.exec(code)) {
    const open = code.indexOf('{', m.index);
    if (open < 0) break;
    let depth = 0, end = open;
    for (; end < code.length; end++) {
      if (code[end] === '{') depth++;
      else if (code[end] === '}' && --depth === 0) break;
    }
    parts.push(code.slice(m.index, end + 1));
  }
  // State variables initialised at declaration run during construction too (contract-level lines with a visibility
  // or immutable/constant keyword; function-local variables never carry these).
  for (const line of code.split(/[;{}]/)) {
    if (/\b(public|private|internal|immutable)\b/.test(line) && /=/.test(line) && !/\bfunction\b|\breturns\b/.test(line)) parts.push(line);
  }
  const text = parts.join('\n');
  if (/\bmsg\s*\.\s*sender\b/.test(text)) return 'msg.sender';
  if (/\btx\s*\.\s*origin\b/.test(text)) return 'tx.origin';
  return null;
}

/** Turns the user's text value into what viem expects for this ABI type. */
function coerce(param: AbiParameter, raw: unknown, owner: Address): unknown {
  const type = param.type;
  const label = param.name || type;
  if (type.endsWith(']')) {
    let list = raw;
    if (typeof raw === 'string') {
      try { list = JSON.parse(raw); } catch { throw new ArgError(`${label}: enter a JSON array, e.g. ["a","b"].`); }
    }
    if (!Array.isArray(list)) throw new ArgError(`${label}: enter a JSON array.`);
    const inner = { ...param, type: type.slice(0, type.lastIndexOf('[')) } as AbiParameter;
    return list.map((x) => coerce(inner, x, owner));
  }
  if (type.startsWith('tuple')) throw new ArgError(`${label}: struct (tuple) constructor parameters are not supported.`);
  const s = typeof raw === 'string' ? raw.trim() : raw;
  if (type === 'address') {
    if (s === 'me' || s === '<my wallet>') return owner;
    if (s === '') throw new ArgError(`${label}: an address is required (or "me" for your wallet).`);
    if (typeof s !== 'string' || !isAddress(s, { strict: false })) throw new ArgError(`${label}: not a valid address.`);
    return getAddress(s);
  }
  if (type === 'bool') {
    if (s === true || s === 'true') return true;
    if (s === false || s === 'false') return false;
    throw new ArgError(`${label}: enter true or false.`);
  }
  if (type === 'string') {
    if (typeof s !== 'string') throw new ArgError(`${label}: enter text.`);
    return s;
  }
  if (/^u?int\d*$/.test(type)) {
    if (typeof s !== 'string' && typeof s !== 'number') throw new ArgError(`${label}: enter a whole number.`);
    const text = String(s).replace(/_/g, '');
    if (!/^-?\d+$/.test(text)) throw new ArgError(`${label}: enter a whole number (in the smallest unit, e.g. wei).`);
    const n = BigInt(text);
    if (type.startsWith('uint') && n < 0n) throw new ArgError(`${label}: must not be negative.`);
    return n;
  }
  if (/^bytes\d*$/.test(type)) {
    if (typeof s !== 'string' || !isHex(s)) throw new ArgError(`${label}: enter hex starting with 0x.`);
    return s;
  }
  throw new ArgError(`${label}: type ${type} is not supported.`);
}

export async function prepareUserDeploy(
  input: {
    source: string; contractName?: string; constructorArgs?: readonly unknown[];
    chainId: number; owner: Address; userId: string; sessionId: string;
  },
  deps: { llm: JsonLlm | null; scanner: Scanner | null; guard: LlmGuard | null; allowOnMainnet: boolean },
): Promise<UserDeployResult> {
  let profile;
  try {
    profile = chainProfile(input.chainId);
  } catch {
    return { status: 'invalid', message: `Contract deployment is not supported on chain ${input.chainId}.` };
  }
  if (!profile.testnet && !deps.allowOnMainnet) {
    return { status: 'blocked', message: 'Your own (unaudited) contract code can only be deployed on test networks. Switch your wallet to a testnet.' };
  }

  // 1. Security checks + ABI-only summary (the code never reaches the LLM).
  const analysis = await analyzeContract({ source: input.source, ...(input.contractName ? { contractName: input.contractName } : {}) }, deps);
  if (analysis.status === 'compile_failed') return { status: 'compile_failed', analysis, ...(analysis.message ? { message: analysis.message } : {}) };
  if (analysis.status !== 'analyzed' || !analysis.contractName) return { status: 'invalid', analysis, message: analysis.message ?? 'The code could not be analyzed.' };
  const failedChecks = explainFindings(analysis.findings ?? []);

  // 2. Recompile for the target chain's EVM version (analysis used a default).
  let compiled;
  try {
    compiled = compile({ 'User.sol': input.source }, profile.evmVersion);
  } catch (error) {
    if (error instanceof CompileError) return { status: 'compile_failed', analysis, message: `The code does not compile for this network (EVM ${profile.evmVersion}).` };
    throw error;
  }
  const main = compiled[`User.sol:${analysis.contractName}`];
  if (!main || !main.bytecode || main.bytecode === '0x') return { status: 'invalid', analysis, message: 'This contract cannot be deployed (abstract contract or interface?).' };

  const ctor = (main.abi as { type: string; inputs?: AbiParameter[] }[]).find((x) => x.type === 'constructor');
  const params = ctor?.inputs ?? [];
  const constructorInputs = params.map((p) => ({ name: p.name ?? '', type: p.type }));
  const warnings: string[] = [];
  if (analysis.scanner?.slither === 'unavailable') warnings.push('The deep static analyzer (Slither) was unavailable, so fewer checks ran.');
  const base = { contractName: analysis.contractName, analysis, failedChecks, constructorInputs, warnings };

  // Ownership must be set from an explicit constructor parameter. msg.sender at construction is the deployment
  // factory (ownership would be lost); tx.origin is phishable. Both are refused, with the fix spelled out.
  const sender = constructionTimeSender(input.source);
  if (analysis.constructorUsesMsgSender || sender === 'msg.sender') {
    return { ...base, status: 'blocked', message: OWNER_FIX_MSG_SENDER };
  }
  if (sender === 'tx.origin') return { ...base, status: 'blocked', message: OWNER_FIX_TX_ORIGIN };
  const given = input.constructorArgs ?? [];
  if (given.length !== params.length) {
    return { ...base, status: 'needs_args', message: params.length ? `The constructor needs ${params.length} value(s): ${constructorInputs.map((p) => `${p.name || '?'} (${p.type})`).join(', ')}.` : 'The constructor takes no values.' };
  }
  let args: unknown[];
  try {
    args = params.map((p, i) => coerce(p, given[i], input.owner));
  } catch (error) {
    if (error instanceof ArgError) return { ...base, status: 'needs_args', message: error.message };
    throw error;
  }

  // An owner/admin parameter set to someone else hands them control: allowed, but said plainly.
  params.forEach((p, i) => {
    if (p.type === 'address' && /owner|admin/i.test(p.name ?? '') && typeof args[i] === 'string' && (args[i] as string).toLowerCase() !== input.owner.toLowerCase()) {
      warnings.push(`"${p.name}" is set to ${args[i] as string}, not your connected wallet: that address, not you, will control the contract.`);
    }
  });

  // 3. Store it as a deployable artifact in this chat; the chat's deploy step picks it up.
  const artifactId = `ctr-${randomUUID()}`;
  let initCode: Hex;
  try {
    initCode = encodeDeployData({ abi: main.abi as Abi, bytecode: main.bytecode, args });
  } catch {
    return { ...base, status: 'needs_args', message: 'The constructor values do not match the parameter types.' };
  }
  const salt = saltFor(input.owner, artifactId, 'main');
  const step: PlannedStep = {
    label: 'main', kind: 'contract_deploy', to: CREATE2_FACTORY_ADDRESS as Address, data: `${salt}${initCode.slice(2)}` as Hex,
    creates: getContractAddress({ opcode: 'CREATE2', from: CREATE2_FACTORY_ADDRESS as Address, salt, bytecode: initCode }),
  };
  saveArtifact({
    id: artifactId, userId: input.userId, sessionId: input.sessionId, chainId: input.chainId, ownerAddress: input.owner,
    origin: 'user', contractType: USER_SUPPLIED, spec: { kind: USER_SUPPLIED, contractName: analysis.contractName },
    sources: { 'User.sol': input.source }, contracts: compiled, steps: [step],
    expectations: { type: 'custom', owner: input.owner, main: step.creates!, upgradeable: 'none', featuresOn: [], featuresOff: [] },
    reports: { userAnalysis: { risk: analysis.risk, findings: analysis.findings, scanner: analysis.scanner, failedChecks, warnings } },
    createdAt: Date.now(),
  });
  return { ...base, status: 'ready', artifactId };
}
