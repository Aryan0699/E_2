export {
  AddressSchema,
  Erc20TransferStepSchema,
  ExecutionAccountSchema,
  ExecutionFeesSchema,
  ExecutionIntentSchema,
  ExecutionStepSchema,
  NativeTransferStepSchema,
  PositiveUintStringSchema,
  UintStringSchema,
  parseExecutionIntent,
} from './execution-intent.js';
export type {
  Erc20TransferStep,
  ExecutionAccount,
  ExecutionFees,
  ExecutionIntent,
  ExecutionStep,
  NativeTransferStep,
} from './execution-intent.js';

export {
  IntentHashSchema,
  canonicalizeExecutionIntent,
  hashExecutionIntent,
} from './intent-hash.js';
export type { IntentHash } from './intent-hash.js';

export {
  AccountStateSchema,
  BalanceSchema,
  GasSummarySchema,
  SimulatedAccountSchema,
  SimulatedChainSchema,
  SimulatedStepSchema,
  SimulationChecksSchema,
  SimulationOutcomeSchema,
  SimulationReasonCodeSchema,
  SimulationReportSchema,
  SignedIntStringSchema,
  TokenBalanceSchema,
  parseSimulationReport,
} from './simulation-report.js';
export type {
  AccountState,
  Balance,
  GasSummary,
  SimulatedAccount,
  SimulatedChain,
  SimulatedStep,
  SimulationChecks,
  SimulationOutcome,
  SimulationReport,
  TokenBalance,
} from './simulation-report.js';

export {
  SIMULATION_STAGES,
  SIMULATOR_ERROR_CODES,
  SimulatorError,
  toSimulatorError,
} from './simulator.errors.js';
export type {
  SimulationStage,
  SimulatorErrorCode,
  SimulatorErrorOptions,
  SimulatorErrorPayload,
} from './simulator.errors.js';
export type { Simulator } from './simulator.types.js';

export {
  createSimulatorRpcClient,
  validateRpcChain,
} from './rpc-client.js';
export type {
  ChainIdClient,
  SimulatorRpcClientOptions,
} from './rpc-client.js';

export { AnvilForkProcess } from './anvil-fork.js';
export type {
  AnvilForkDependencies,
  AnvilForkInfo,
  AnvilForkOptions,
  AnvilForkState,
  AnvilProbe,
  AnvilSpawn,
} from './anvil-fork.js';

export { AnvilSnapshotIsolation, parseSnapshotId } from './snapshot-isolation.js';
export type {
  AnvilSnapshotClient,
  AnvilSnapshotId,
} from './snapshot-isolation.js';

export {
  SimulatorStateReader,
  buildStateReadPlan,
  classifyCode,
  decodeErc20TransferData,
  sanitizeTokenDecimals,
  sanitizeTokenSymbol,
  stateReadClientFromPublicClient,
} from './state-reader.js';
export type {
  CodeKind,
  Erc20TransferData,
  ObservedAccountState,
  ObservedCode,
  ObservedTokenState,
  StateReadClient,
  StateReadOptions,
  StateReadPlan,
} from './state-reader.js';

export {
  FAILURE_REASONS,
  classifyRejection,
  classifyRevert,
} from './failure-reasons.js';
export type { FailureReason } from './failure-reasons.js';

export { EoaExecutor, eoaExecutionClientFromViem } from './eoa-executor.js';
export type {
  EoaExecutionClient,
  EoaExecutionResult,
  EoaExecutorOptions,
  EoaReceipt,
  EoaStepExecution,
  EoaStepReasonCode,
  EoaStepStatus,
  EoaTransactionDetails,
  EoaTransactionRequest,
  ViemEoaClients,
} from './eoa-executor.js';

export { buildEoaSimulationReport } from './report-builder.js';
export type { EoaSimulationReportInput } from './report-builder.js';

export {
  EoaSimulator,
  createEoaSimulatorFromViem,
  sameObservedState,
} from './eoa-simulator.js';

export {
  createSimulatorContainer,
  createSimulatorViemClients,
} from './runtime.js';
export type {
  SimulatorContainer,
  SimulatorRuntimeClientOptions,
} from './runtime.js';
export type {
  EoaSimulationChainClient,
  EoaSimulationExecutor,
  EoaSimulationIsolation,
  EoaSimulationStateReader,
  EoaSimulatorDependencies,
  EoaSimulatorOptions,
} from './eoa-simulator.js';
