import { keccak256, stringToHex } from 'viem';
import { z } from 'zod';

import {
  parseExecutionIntent,
  type ExecutionIntent,
  type ExecutionStep,
} from './execution-intent.js';

const INTENT_HASH_DOMAIN = 'wallet-agent.execution-intent.v1';

export const IntentHashSchema = z.string().regex(
  /^0x[0-9a-f]{64}$/,
  'Expected a normalized Keccak-256 execution intent hash',
);

export type IntentHash = z.infer<typeof IntentHashSchema>;

/**
 * Produces the only serialization that may be used for ExecutionIntent hashing.
 * It normalizes case and reconstructs every object in a fixed field order.
 */
export function canonicalizeExecutionIntent(value: ExecutionIntent): string {
  const intent = parseExecutionIntent(value);
  return JSON.stringify({
    domain: INTENT_HASH_DOMAIN,
    intent: {
      version: intent.version,
      requestId: intent.requestId,
      chainId: intent.chainId,
      account: {
        type: intent.account.type,
        address: intent.account.address.toLowerCase(),
      },
      steps: intent.steps.map(canonicalStep),
    },
  });
}

export function hashExecutionIntent(intent: ExecutionIntent): IntentHash {
  return IntentHashSchema.parse(
    keccak256(stringToHex(canonicalizeExecutionIntent(intent))),
  );
}

function canonicalStep(step: ExecutionStep) {
  return {
    kind: step.kind,
    to: step.to.toLowerCase(),
    value: step.value,
    data: step.data.toLowerCase(),
    ...(step.gas === undefined ? {} : { gas: step.gas }),
    ...(step.fees === undefined ? {} : {
      fees: {
        maxFeePerGas: step.fees.maxFeePerGas,
        maxPriorityFeePerGas: step.fees.maxPriorityFeePerGas,
      },
    }),
    ...(step.nonce === undefined ? {} : { nonce: step.nonce }),
  };
}
