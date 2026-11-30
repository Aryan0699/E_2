// EVALUATION ONLY (core/scripts/contract-rag-eval.ts). Sends its prompt to an LLM WITHOUT the firewall:
// never call this with real user text.
/**
 * Generates test specifications from a fresh LLM session.
 * The LLM is prompted with the original user request and the compiled contract ABI.
 * It should respond with a JSON array where each element describes a test case.
 *
 * Example output format:
 * [
 *   { "name": "should allow owner to withdraw", "description": "Calls withdraw() and expects success", "steps": ["await contract.withdraw()"] },
 *   { "name": "reject non‑owner", "description": "Non‑owner calling withdraw should revert", "steps": ["await expect(contract.connect(other).withdraw()).to.be.reverted"] }
 * ]
 */
import { llmFromEnv } from './llm.js';

export async function generateTestsFromLLM(userPrompt: string, abi: any): Promise<any[]> {
  const llm = llmFromEnv();

  const systemPrompt = `You are an expert Solidity test writer. Given a user request describing the desired contract behavior and the contract's ABI, generate a concise list of test cases that validate the intent. Return ONLY a JSON array (no markdown, no extra text). Each test case should include a descriptive name and, optionally, steps or assertions. Focus on functional correctness; do not generate duplicate or trivial tests.`;

  const userMessage = `User request:\n"${userPrompt}"\n\nContract ABI (JSON):\n${JSON.stringify(abi, null, 2)}`;

  // Fresh session, JSON mode: the client returns a JSON object, so the tests come back under "tests".
  try {
    const out = await llm.json<{ tests?: unknown }>(`${systemPrompt} Wrap the array as {"tests": [...]}.`, userMessage);
    return Array.isArray(out.tests) ? out.tests : [];
  } catch (e) {
    console.error('LLM test generation failed:', e);
    return [];
  }
}
