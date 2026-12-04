// EVALUATION ONLY (core/scripts/contract-rag-eval.ts). Sends its prompt to an LLM WITHOUT the firewall:
// never call this with real user text.
import { llmFromEnv } from './llm.js';

export interface GeneratedTest {
  name: string;
  category: 'access_control' | 'behavior' | 'value_flow' | 'state' | 'edge_case';
  description: string;
  /** Caller role for this test: "owner", "anyone", a named role, or "attacker" for access-control rejections. */
  caller: string;
  /** Function(s) under test. */
  functions: string[];
  /** Concrete assertions — precise enough that a test runner can execute them. */
  assertions: string[];
  /** Expected revert: set when the call should fail, with the revert reason or true if any revert. */
  expectRevert?: string | true;
}

const SYSTEM = `You are an expert Solidity smart-contract tester. Given the user's original request and the
contract ABI, produce a minimal but complete set of test specifications that together prove the contract
satisfies every stated requirement.

RULES:
1. Token names, symbols and other string constants in the request (e.g. "Shreyas Coin", "SC") are REAL values
   already compiled into the contract — assert them exactly (e.g. expect(await token.name()).to.equal("Shreya Coin")).
2. Numeric tokens like <Placeholder_Number7> represent compile-time constants — reference them by their role
   (e.g. "tax rate") and assert the resulting behaviour, not the literal token.
3. For every function that the request restricts to a role, generate two tests: one that succeeds (correct caller)
   and one that reverts (wrong caller, category "access_control").
4. For every ETH or token flow, assert balances before and after to the nearest unit.
5. For every state-changing function, assert that the relevant getter returns the updated value.
6. Cover at least one edge case per distinct behaviour: zero amount, repeat action, missing prerequisite, etc.
7. Do NOT generate trivial deployment tests or duplicate tests.
8. Keep assertions concrete: use actual function names from the ABI, exact string values from the request,
   and event names from the ABI.

Return ONLY valid JSON: {"tests": [{"name":string,"category":"access_control"|"behavior"|"value_flow"|"state"|"edge_case","description":string,"caller":string,"functions":string[],"assertions":string[],"expectRevert"?:string|true}]}`;

export async function generateTestsFromLLM(userPrompt: string, abi: unknown[]): Promise<GeneratedTest[]> {
  const llm = llmFromEnv();
  const userMessage = `User request:\n"${userPrompt}"\n\nContract ABI:\n${JSON.stringify(abi, null, 2)}`;
  try {
    const out = await llm.json<{ tests?: unknown }>(SYSTEM, userMessage);
    if (!Array.isArray(out.tests)) return [];
    return out.tests.filter(isGeneratedTest);
  } catch (e) {
    console.error('LLM test generation failed:', e);
    return [];
  }
}

function isGeneratedTest(item: unknown): item is GeneratedTest {
  if (!item || typeof item !== 'object') return false;
  const t = item as Record<string, unknown>;
  return typeof t['name'] === 'string' &&
    typeof t['description'] === 'string' &&
    typeof t['caller'] === 'string' &&
    Array.isArray(t['functions']) &&
    Array.isArray(t['assertions']);
}
