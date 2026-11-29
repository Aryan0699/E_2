import type { Address } from 'viem';

import { deployedAddress, parseExecutionIntent, type ExecutionIntent } from '../domain/execution-intent.js';
import { SimulatorError } from './simulator.errors.js';

/*
 * Request adapter: turns an ExecutionIntent into what the simulator needs (a validated intent, decoded ERC-20
 * transfers, and the set of addresses whose state must be read).
 */

export interface Erc20TransferData {
  readonly recipient: Address;
  readonly amount: bigint;
}

export interface StateReadPlan {
  readonly account: Address;
  readonly tokens: readonly Address[];
  readonly codeAddresses: readonly Address[];
}

export function parseIntentForSimulation(value: unknown): ExecutionIntent {
  try {
    return parseExecutionIntent(value);
  } catch (cause) {
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'The simulator received an invalid execution intent.',
      { cause },
    );
  }
}

export function buildStateReadPlan(intent: ExecutionIntent): StateReadPlan {
  const account = normalizeAddress(intent.account.address);
  const tokens: Address[] = [];
  const codeAddresses: Address[] = [];
  const tokenKeys = new Set<string>();
  const codeKeys = new Set<string>();

  const addToken = (address: string) => addUnique(tokens, tokenKeys, address);
  const addCode = (address: string) => addUnique(codeAddresses, codeKeys, address);

  addCode(account);
  for (const step of intent.steps) {
    if (step.kind !== 'erc20_transfer') {
      // Native transfer recipient, the CREATE2 factory, or a contract this intent creates.
      addCode(step.to);
      continue;
    }
    addToken(step.to);
    addCode(step.to);
    addCode(decodeErc20TransferData(step.data).recipient);
  }

  return { account, tokens, codeAddresses };
}

/** Addresses the intent's contract_deploy steps create, lower-case, in step order. */
export function createdAddresses(intent: ExecutionIntent): Address[] {
  return intent.steps.flatMap((step) => (step.kind === 'contract_deploy' ? [deployedAddress(step) as Address] : []));
}

export function decodeErc20TransferData(data: string): Erc20TransferData {
  if (!/^0xa9059cbb[0-9a-fA-F]{128}$/.test(data)) {
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'The ERC-20 transfer calldata is invalid.',
    );
  }
  return {
    recipient: normalizeAddress(`0x${data.slice(34, 74)}`),
    amount: BigInt(`0x${data.slice(74, 138)}`),
  };
}

function normalizeAddress(address: string): Address {
  return address.toLowerCase() as Address;
}

function addUnique(target: Address[], keys: Set<string>, address: string): void {
  const normalized = normalizeAddress(address);
  if (keys.has(normalized)) return;
  keys.add(normalized);
  target.push(normalized);
}
