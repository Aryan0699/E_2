import { decodeFunctionData, encodeFunctionData, parseAbi, type Abi, type AbiParameter, type Hex } from 'viem';
import { z } from 'zod';

// Labels are model assertions, not verified contract semantics. Unknown labels are retained but never trusted.
export const ParameterTagsSchema = z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(128);
export const CallAnnotationsSchema = z.object({
  function_name: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/).max(128),
  input_types: z.array(z.string().min(1).max(1024)).max(128),
  parameter_tags: ParameterTagsSchema,
}).strict().refine((c) => c.input_types.length === c.parameter_tags.length, 'One tag is required per input parameter');
export type CallAnnotations = z.infer<typeof CallAnnotationsSchema>;

export function callAbi(call: Pick<CallAnnotations, 'function_name' | 'input_types'>): Abi {
  return parseAbi([`function ${call.function_name}(${call.input_types.join(',')})`]);
}

/** Decode the bytes actually being sent, and reject metadata that does not canonically describe them. */
export function decodeAnnotatedCall(call: CallAnnotations, data: string): readonly unknown[] {
  const abi = callAbi(call);
  const decoded = decodeFunctionData({ abi, data: data as Hex });
  const args = decoded.args ?? [];
  if (encodeFunctionData({ abi, functionName: call.function_name, args } as never).toLowerCase() !== data.toLowerCase()) {
    throw new Error('Call annotations do not match canonical calldata');
  }
  call.parameter_tags.forEach((tag, i) => {
    const type = abi[0]?.type === 'function' ? abi[0].inputs[i]?.type : undefined;
    if (['recipient_address', 'asset_address', 'spender_address'].includes(tag) && type !== 'address') {
      throw new Error('Address tags require a scalar address parameter');
    }
    if (['amount_transferred', 'maximum_amount_transferred', 'approval_amount'].includes(tag) && !/^uint\d*$/.test(type ?? '')) {
      throw new Error('Amount tags require a scalar unsigned integer parameter');
    }
  });
  return args;
}

/** Convert structured JSON arguments using the ABI, never round a JSON number into a different integer. */
export function coerceAbiArgument(param: AbiParameter, raw: unknown): unknown {
  const array = /^(.*)\[([0-9]*)\]$/.exec(param.type);
  if (array || param.type === 'tuple') {
    const values: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(values)) throw new Error('Arrays and tuples require positional JSON arrays');
    if (array) {
      if (array[2] && values.length !== Number(array[2])) throw new Error('Incorrect fixed array length');
      return values.map((v) => coerceAbiArgument({ ...param, type: array[1]! } as AbiParameter, v));
    }
    const components = 'components' in param ? param.components : [];
    if (values.length !== components.length) throw new Error('Incorrect tuple length');
    return components.map((p, i) => coerceAbiArgument(p, values[i]));
  }
  if (/^(u?int)\d*$/.test(param.type)) {
    if (typeof raw === 'number' && !Number.isSafeInteger(raw)) throw new Error('Quote large integers in JSON arrays');
    if (!/^-?\d+$/.test(String(raw).trim())) throw new Error('Expected integer');
    return BigInt(String(raw).trim());
  }
  if (param.type === 'bool') {
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    throw new Error('Expected boolean');
  }
  if (typeof raw !== 'string') throw new Error('Expected string');
  return raw;
}
