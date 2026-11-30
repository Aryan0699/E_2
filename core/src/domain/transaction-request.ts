import { z } from 'zod';

import {
  AddressSchema,
  PositiveUintStringSchema,
  UintStringSchema,
  type ExecutionIntent,
  type ExecutionStep,
} from './execution-intent.js';

/**
 * An unsigned transaction for the user's own wallet to sign and send, one per intent step.
 *
 * The backend never signs for the user. It hands these plain JSON objects to the client, which passes them to the
 * wallet unchanged (e.g. Wagmi `sendTransaction`), and later checks what was actually mined against them.
 *
 * Only fields the intent fixes are present. Anything absent (gas, fees, nonce) is left to the wallet. Big numbers are
 * normalized decimal strings so the object survives JSON on every platform; the client converts them to bigint.
 */
export const TransactionRequestSchema = z.object({
  /** 1-based intent step this transaction carries out. */
  stepIndex: z.number().int().positive().safe(),
  dependsOn: z.array(z.number().int().positive().safe()).optional(),
  chainId: z.number().int().positive().safe(),
  /** The account that must sign. A request sent from any other account does not count as this step. */
  from: AddressSchema,
  to: AddressSchema,
  value: UintStringSchema,
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/, 'Expected 0x-prefixed hex bytes'),
  gas: PositiveUintStringSchema.optional(),
  nonce: UintStringSchema.optional(),
  maxFeePerGas: UintStringSchema.optional(),
  maxPriorityFeePerGas: UintStringSchema.optional(),
}).strict().refine(
  (request) => (request.maxFeePerGas === undefined) === (request.maxPriorityFeePerGas === undefined),
  { message: 'maxFeePerGas and maxPriorityFeePerGas come together or not at all' },
);

export type TransactionRequest = z.infer<typeof TransactionRequestSchema>;

/**
 * Turns a resolved intent into the transactions the user's wallet sends, in step order.
 *
 * Works from the fields every step shares (`to`, `value`, `data` and the optional gas/fees/nonce), never from the
 * step kind, so new step kinds need no change here. Input is validated by the caller (`parseExecutionIntent`); the
 * output is checked against `TransactionRequestSchema` before it is returned.
 */
export function intentToTransactionRequests(intent: ExecutionIntent): readonly TransactionRequest[] {
  return intent.steps.map((step, offset) => TransactionRequestSchema.parse(toRequest(intent, step, offset + 1)));
}

function toRequest(intent: ExecutionIntent, step: ExecutionStep, stepIndex: number): TransactionRequest {
  return {
    stepIndex,
    ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
    chainId: intent.chainId,
    from: intent.account.address,
    to: step.to,
    value: step.value,
    data: step.data,
    ...(step.gas === undefined ? {} : { gas: step.gas }),
    ...(step.nonce === undefined ? {} : { nonce: step.nonce }),
    ...(step.fees === undefined ? {} : {
      maxFeePerGas: step.fees.maxFeePerGas,
      maxPriorityFeePerGas: step.fees.maxPriorityFeePerGas,
    }),
  };
}
