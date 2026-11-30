// Public compatibility name; reuse the branch's unified preparation implementation.
import type { z } from 'zod';
import type { ToolContext } from '../define_tool.js';
import { ProposeTransactionSchema, proposeTransaction } from './propose_transaction.js';
export { toSimulationView, type SimulateTransactionResult } from './propose_transaction.js';
export const SimulateTransactionSchema = ProposeTransactionSchema.omit({ mode: true });
export async function simulateTransaction(input: z.infer<typeof SimulateTransactionSchema>, context?: ToolContext) {
  return proposeTransaction({ ...input, mode: 'simulate' }, context);
}
