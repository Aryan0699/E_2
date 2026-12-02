// artifact_facts.ts
// Plain-language facts about a contract this chat BUILT, so the agent can answer follow-up questions about it
// ("who is the owner?", "what address did you pass as defaultAdmin?", "is it upgradeable?") without rebuilding it
// and without inventing an answer.
//
// PRIVACY: the only user-controlled strings here are the name and symbol, which reached us through the firewall and
// are stored exactly as the spec held them (a placeholder stays a placeholder). The owner is never written out as a
// real address: it is the connected wallet, named with the same `<ConnectedWallet>` token the agent already uses.

import { featureById } from './catalog.js';
import type { CompiledContract } from './compile.js';
import type { ArtifactRecord } from './store.js';

const WALLET = '<ConnectedWallet>';

interface AbiEntry {
  readonly type: string;
  readonly name?: string;
  readonly inputs?: readonly { readonly name?: string; readonly type: string }[];
}

const entries = (c: CompiledContract): readonly AbiEntry[] => c.abi as unknown as readonly AbiEntry[];
const find = (c: CompiledContract, type: string, name?: string) =>
  entries(c).find((e) => e.type === type && (name === undefined || e.name === name));

/** The contract a step deploys, found by the source file its label belongs to. */
function compiledFor(artifact: ArtifactRecord, file: string): CompiledContract | undefined {
  const hit = Object.entries(artifact.contracts).find(([key]) => key.startsWith(`${file}:`));
  return hit?.[1];
}

/**
 * Who fills each address parameter. Mirrors `addressArgs` in build.ts exactly: a parameter whose name matches another
 * contract in the same plan gets that contract's address, and every other address parameter gets the owner.
 */
function addressFills(
  inputs: readonly { readonly name?: string; readonly type: string }[],
  links: Readonly<Record<string, string>>,
): string[] {
  return inputs.map((input) => {
    const name = (input.name ?? '').replace(/^_/, '');
    if (input.type !== 'address') return `${name || 'value'}: not an address parameter`;
    const linked = links[name.toLowerCase()];
    return `${name || 'value'} = ${linked ?? `${WALLET} (your connected wallet, the deployer and owner)`}`;
  });
}

/**
 * LLM-safe description of a built contract: what it is, what is switched on, and the exact value passed for every
 * constructor/initializer parameter. Returns null when the artifact is not one this chat built.
 */
export function builtContractFacts(artifact: ArtifactRecord): string | null {
  const e = artifact.expectations;
  if (!e) return null;
  const origin = artifact.origin === 'openzeppelin' ? 'built from the OpenZeppelin Wizard templates'
    : artifact.origin === 'rag' ? 'custom code generated for this request' : 'the code the user uploaded';
  const lines = [
    `A smart contract was BUILT in this chat (${origin}) and is waiting to be deployed, or was deployed from this chat.`,
    'These facts come from the build itself: answer the user\'s questions about this contract only from them, and say plainly when something is not listed here.',
    `Type: ${e.type}. Name: ${e.name ?? 'not set'}.${e.symbol ? ` Symbol: ${e.symbol}.` : ''}`,
    `Upgradeable: ${e.upgradeable === 'none' ? 'no (not upgradeable)' : `yes, ${e.upgradeable.toUpperCase()} proxy`}.`,
    `Owner: ${WALLET}. Every ownership, admin and role parameter below is set to that one address; the build never uses any other address.`,
  ];
  if (e.totalSupplyWei) lines.push(`Initial supply minted to the owner, in the smallest unit (wei): ${e.totalSupplyWei}.`);

  const on = e.featuresOn.map((id) => featureById.get(id)?.definition ?? id);
  lines.push(on.length ? `Features switched ON: ${e.featuresOn.join(', ')} (${on.join(' ')})` : 'No optional features are switched on.');
  if (e.featuresOff.length) lines.push(`Features explicitly switched OFF (the contract cannot do these): ${e.featuresOff.join(', ')}.`);

  // Addresses the deploy plan creates, and what every address parameter is filled with.
  const links: Record<string, string> = {};
  if (e.governor) {
    links['token'] = `the voting token deployed in this same plan (${e.governor.token})`;
    links['timelock'] = `the TimelockController deployed in this same plan (${e.governor.timelock})`;
  }
  for (const step of artifact.steps) {
    if (step.kind !== 'contract_deploy' || !step.creates) continue;
    lines.push(`Deploy step "${step.label}" creates ${step.creates} (address known in advance: it is deployed with CREATE2).`);
  }
  lines.push(`The address users interact with is ${e.main}.`);
  if (e.implementation) {
    lines.push(`${e.implementation} is the implementation (logic) contract; ${e.main} is the proxy that holds the state. Upgrades change which implementation the proxy points to.`);
  }

  const main = compiledFor(artifact, 'Main.sol') ?? compiledFor(artifact, 'Governor.sol') ?? compiledFor(artifact, 'Rag.sol');
  if (main) {
    const initializer = find(main, 'function', 'initialize');
    const constructorEntry = find(main, 'constructor');
    const setup = initializer ?? constructorEntry;
    if (setup) {
      const label = initializer ? 'initialize(...) (called once, inside the proxy\'s own constructor, atomically with the deployment)' : 'the constructor';
      const fills = addressFills(setup.inputs ?? [], links);
      lines.push(fills.length
        ? `Values passed to ${label}: ${fills.join('; ')}.`
        : `${label} takes no parameters.`);
    }
  }
  if (e.governor) {
    lines.push(`Governor settings: voting delay ${e.governor.votingDelay} seconds, voting period ${e.governor.votingPeriod} seconds, quorum ${e.governor.quorumPercent}% of the voting token.`);
  }
  lines.push('The full source code is behind the "Show code" button on the report card under the reply that generated it.');
  return lines.join('\n');
}
