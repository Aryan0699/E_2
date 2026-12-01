import { getContractAddress, keccak256, stringToHex, type Hex } from 'viem';
import { z } from 'zod';
import { CallAnnotationsSchema, decodeAnnotatedCall } from './call-annotations.js';

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const UINT_PATTERN = /^(0|[1-9][0-9]*)$/;
const POSITIVE_UINT_PATTERN = /^[1-9][0-9]*$/;
const ERC20_TRANSFER_DATA_PATTERN = /^0xa9059cbb[0-9a-fA-F]{128}$/;

export const AddressSchema = z.string().regex(ADDRESS_PATTERN, 'Invalid EVM address');
export const UintStringSchema = z.string().regex(UINT_PATTERN, 'Expected a normalized unsigned decimal string');
export const PositiveUintStringSchema = z
  .string()
  .regex(POSITIVE_UINT_PATTERN, 'Expected a normalized positive decimal string');

export const ExecutionAccountSchema = z.object({
  type: z.enum(['eoa', 'simple', 'kernel']),
  address: AddressSchema,
}).strict();

export const ExecutionFeesSchema = z.object({
  maxFeePerGas: UintStringSchema,
  maxPriorityFeePerGas: UintStringSchema,
}).strict().superRefine((fees, ctx) => {
  if (BigInt(fees.maxPriorityFeePerGas) > BigInt(fees.maxFeePerGas)) {
    ctx.addIssue({
      code: 'custom',
      path: ['maxPriorityFeePerGas'],
      message: 'maxPriorityFeePerGas must not exceed maxFeePerGas',
    });
  }
});

const OptionalTransactionFields = {
  /** 1-based earlier steps that must confirm before this step can be signed. */
  dependsOn: z.array(z.number().int().positive().safe()).min(1).optional(),
  gas: PositiveUintStringSchema.optional(),
  fees: ExecutionFeesSchema.optional(),
  nonce: UintStringSchema.optional(),
};

export const NativeTransferStepSchema = z.object({
  kind: z.literal('native_transfer'),
  to: AddressSchema,
  value: PositiveUintStringSchema,
  data: z.literal('0x'),
  ...OptionalTransactionFields,
}).strict();

export const Erc20TransferStepSchema = z.object({
  kind: z.literal('erc20_transfer'),
  /** The ERC-20 token contract address. */
  to: AddressSchema,
  value: z.literal('0'),
  call: CallAnnotationsSchema.optional(),
  data: z.string().regex(
    ERC20_TRANSFER_DATA_PATTERN,
    'Expected exact ERC-20 transfer(address,uint256) calldata',
  ),
  ...OptionalTransactionFields,
}).strict();

/**
 * The deterministic CREATE2 deployment proxy (same address on every chain that has it). Contract deployments only
 * ever call this address; the server builds their data from a stored artifact, never from model input.
 */
export const CREATE2_FACTORY_ADDRESS = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
/** keccak256 of the factory's runtime code, checked on-chain before a deploy is simulated. */
export const CREATE2_FACTORY_CODE_HASH = '0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989';

export const ContractDeployStepSchema = z.object({
  kind: z.literal('contract_deploy'),
  to: AddressSchema.refine((a) => a.toLowerCase() === CREATE2_FACTORY_ADDRESS, 'contract_deploy must call the CREATE2 factory'),
  value: UintStringSchema,
  /** 32-byte salt followed by the creation code. */
  data: z.string().max(200_000).regex(/^0x[0-9a-fA-F]{64}(?:[0-9a-fA-F]{2})+$/, 'Expected salt + creation code'),
  ...OptionalTransactionFields,
}).strict();

/** A setup call (e.g. role wiring) into a contract created by an earlier step of the SAME intent, never elsewhere. */
export const ContractSetupStepSchema = z.object({
  kind: z.literal('contract_setup'),
  to: AddressSchema,
  value: z.literal('0'),
  data: z.string().max(20_000).regex(/^0x[0-9a-fA-F]{8}(?:[0-9a-fA-F]{2})*$/, 'Expected calldata'),
  ...OptionalTransactionFields,
}).strict();

/** Raw call to an existing address, including payable and fallback calls. Not a contract deployment. */
export const ContractCallStepSchema = z.object({
  kind: z.literal('contract_call'),
  to: AddressSchema,
  value: UintStringSchema,
  call: CallAnnotationsSchema.optional(),
  data: z.string().max(20_000).regex(/^0x(?:[0-9a-fA-F]{2})*$/, 'Expected 0x-prefixed hex bytes'),
  ...OptionalTransactionFields,
}).strict();

export const ExecutionStepSchema = z.discriminatedUnion('kind', [
  NativeTransferStepSchema,
  Erc20TransferStepSchema,
  ContractCallStepSchema,
  ContractDeployStepSchema,
  ContractSetupStepSchema,
]);

/** Address a contract_deploy step creates (CREATE2 through the factory), lower-case. */
export function deployedAddress(step: { readonly to: string; readonly data: string }): string {
  return getContractAddress({
    opcode: 'CREATE2',
    from: step.to as Hex,
    salt: `0x${step.data.slice(2, 66)}` as Hex,
    bytecode: `0x${step.data.slice(66)}` as Hex,
  }).toLowerCase();
}

export const ExecutionIntentSchema = z.object({
  version: z.literal('1'),
  requestId: z.string().min(1).max(100),
  chainId: z.number().int().positive().safe(),
  account: ExecutionAccountSchema,
  steps: z.array(ExecutionStepSchema).min(1),
}).strict().superRefine((intent, ctx) => {
  intent.steps.forEach((step, index) => {
    if (step.dependsOn?.some((n) => n > index) || new Set(step.dependsOn).size !== (step.dependsOn?.length ?? 0)) {
      ctx.addIssue({ code: 'custom', path: ['steps', index, 'dependsOn'], message: 'Dependencies must be unique earlier step positions' });
    }
    if ('call' in step && step.call) {
      try { decodeAnnotatedCall(step.call, step.data); }
      catch {
        ctx.addIssue({ code: 'custom', path: ['steps', index, 'call'], message: 'Invalid parameter tags or call annotations do not match calldata' });
      }
    }
  });
  const stepsWithNonce = intent.steps.filter((step) => step.nonce !== undefined);
  if (stepsWithNonce.length !== 0 && stepsWithNonce.length !== intent.steps.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['steps'],
      message: 'nonce must be provided on every step or on no steps',
    });
    return;
  }

  const created = new Set<string>();
  intent.steps.forEach((step, index) => {
    if (step.kind === 'contract_deploy') created.add(deployedAddress(step));
    if (step.kind === 'contract_setup' && !created.has(step.to.toLowerCase())) {
      ctx.addIssue({ code: 'custom', path: ['steps', index, 'to'], message: 'contract_setup may only call a contract created earlier in this intent' });
    }
  });

  for (let index = 1; index < intent.steps.length; index += 1) {
    const previous = intent.steps[index - 1];
    const current = intent.steps[index];
    if (previous?.nonce === undefined || current?.nonce === undefined) continue;
    if (BigInt(current.nonce) !== BigInt(previous.nonce) + 1n) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', index, 'nonce'],
        message: 'step nonces must be consecutive',
      });
    }
  }
});

export type ExecutionAccount = z.infer<typeof ExecutionAccountSchema>;
export type ExecutionFees = z.infer<typeof ExecutionFeesSchema>;
export type NativeTransferStep = z.infer<typeof NativeTransferStepSchema>;
export type Erc20TransferStep = z.infer<typeof Erc20TransferStepSchema>;
export type ContractDeployStep = z.infer<typeof ContractDeployStepSchema>;
export type ContractSetupStep = z.infer<typeof ContractSetupStepSchema>;
export type ContractCallStep = z.infer<typeof ContractCallStepSchema>;
export type ExecutionStep = z.infer<typeof ExecutionStepSchema>;
export type ExecutionIntent = z.infer<typeof ExecutionIntentSchema>;

export function parseExecutionIntent(value: unknown): ExecutionIntent {
  return ExecutionIntentSchema.parse(value);
}

// --- Canonical intent hash ----------------------------------------------------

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
    ...(step.dependsOn ? { dependsOn: [...step.dependsOn].sort((a, b) => a - b) } : {}),
    kind: step.kind,
    to: step.to.toLowerCase(),
    value: step.value,
    data: step.data.toLowerCase(),
    ...('call' in step && step.call ? { call: {
      function_name: step.call.function_name,
      input_types: step.call.input_types,
      parameter_tags: step.call.parameter_tags,
    } } : {}),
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

/** Compact a surviving subset while preserving the meaning of its dependency positions. */
export function selectExecutionSteps(steps: readonly ExecutionStep[], positions: readonly number[]): ExecutionStep[] {
  return positions.map((n) => {
    const step = steps[n - 1]!;
    if (!step.dependsOn) return step;
    const dependsOn = step.dependsOn.map((parent) => positions.indexOf(parent) + 1);
    if (dependsOn.includes(0)) throw new Error('An executable step lost its prerequisite');
    return { ...step, dependsOn };
  });
}
