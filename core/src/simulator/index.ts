// Shared domain contracts (re-exported so consumers can import everything simulator-related from here).
export {
  AddressSchema,
  ContractCallStepSchema,
  Erc20TransferStepSchema,
  ExecutionAccountSchema,
  ExecutionFeesSchema,
  ExecutionIntentSchema,
  ExecutionStepSchema,
  IntentHashSchema,
  NativeTransferStepSchema,
  PositiveUintStringSchema,
  UintStringSchema,
  canonicalizeExecutionIntent,
  hashExecutionIntent,
  parseExecutionIntent,
} from '../domain/execution-intent.js';
export type {
  ContractCallStep,
  Erc20TransferStep,
  ExecutionAccount,
  ExecutionFees,
  ExecutionIntent,
  ExecutionStep,
  IntentHash,
  NativeTransferStep,
} from '../domain/execution-intent.js';

export {
  AccountStateSchema,
  BalanceSchema,
  GasSummarySchema,
  SimulatedAccountSchema,
  SimulatedChainSchema,
  SimulatedStepSchema,
  SimulatedTransferSchema,
  SimulationChecksSchema,
  SimulationOutcomeSchema,
  SimulationReasonCodeSchema,
  SimulationReportSchema,
  SignedIntStringSchema,
  TokenBalanceSchema,
  parseSimulationReport,
} from '../domain/simulation-report.js';
export type {
  AccountState,
  Balance,
  GasSummary,
  SimulatedAccount,
  SimulatedChain,
  SimulatedStep,
  SimulatedTransfer,
  SimulationChecks,
  SimulationOutcome,
  SimulationReport,
  TokenBalance,
} from '../domain/simulation-report.js';

// Simulator boundary.
export type {
  SessionSimulator,
  SimulationForkInfo,
  SimulationSession,
  Simulator,
} from './simulator.types.js';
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

export {
  SimulatorService,
  SupervisedSimulator,
  createSimulatorContainer,
  createSimulatorViemClients,
  startSessionRuntime,
  startSimulatorRuntime,
} from './simulator.service.js';
export type {
  AccountSimulators,
  SimulatorContainer,
  SimulatorRuntime,
  SimulatorRuntimeClientOptions,
  SimulatorStatus,
  SimulatorSupervisorEvent,
  SupervisedSimulatorOptions,
} from './simulator.service.js';

// Request and report adapters.
export {
  buildStateReadPlan,
  decodeErc20TransferData,
  parseIntentForSimulation,
} from './request-adapter.js';
export type { Erc20TransferData, StateReadPlan } from './request-adapter.js';

export { SIMULATION_NOTICES, buildEoaSimulationReport } from './report-adapter.js';
export type { EoaSimulationReportInput, SimulationNotice } from './report-adapter.js';

// Chain fork: RPC client, snapshot isolation, managed Anvil.
export {
  AnvilForkProcess,
  AnvilSnapshotIsolation,
  createSimulatorRpcClient,
  findFreeLocalPort,
  parseSnapshotId,
  validateRpcChain,
} from './chain-fork.js';
export type {
  AnvilForkDependencies,
  AnvilForkInfo,
  AnvilForkOptions,
  AnvilForkState,
  AnvilProbe,
  AnvilSnapshotClient,
  AnvilSnapshotId,
  AnvilSpawn,
  ChainIdClient,
  SimulatorRpcClientOptions,
} from './chain-fork.js';

// Fork state reads.
export {
  SimulatorStateReader,
  classifyCode,
  sanitizeTokenDecimals,
  sanitizeTokenSymbol,
  stateReadClientFromPublicClient,
} from './state-cache.js';
export type {
  CodeKind,
  ObservedAccountState,
  ObservedCode,
  ObservedTokenState,
  StateReadClient,
  StateReadOptions,
} from './state-cache.js';

// EOA simulation.
export {
  FAILURE_REASONS,
  classifyRejection,
  classifyRevert,
} from './eoa/failure-reasons.js';
export type { FailureReason } from './eoa/failure-reasons.js';

export { EoaExecutor, decodeTransferLogs, eoaExecutionClientFromViem } from './eoa/eoa-executor.js';
export type {
  EoaExecutionClient,
  EoaExecutionResult,
  EoaExecutorOptions,
  EoaLog,
  EoaReceipt,
  EoaStepExecution,
  EoaStepReasonCode,
  EoaStepStatus,
  EoaTransactionDetails,
  EoaTransactionRequest,
  TokenTransfer,
  ViemEoaClients,
} from './eoa/eoa-executor.js';

export {
  EoaSimulator,
  createEoaSimulatorFromViem,
  discoverUnnamedTokens,
  readBaseFee,
  sameObservedState,
} from './eoa/eoa-simulator.js';
export type {
  EoaSimulationChainClient,
  EoaSimulationExecutor,
  EoaSimulationIsolation,
  EoaSimulationStateReader,
  EoaSimulatorDependencies,
  EoaSimulatorOptions,
} from './eoa/eoa-simulator.js';

// Per-request sessions: one private fork per session, steps run one at a time.
export { EoaSimulationSession, cutIntent } from './eoa/eoa-session.js';
export type {
  EoaSessionDependencies,
  EoaSessionOptions,
  EoaSessionStepExecutor,
} from './eoa/eoa-session.js';
export { ForkSessionPool } from './session-pool.js';
export type {
  ForkSession,
  SessionForkRuntime,
  SessionPoolEvent,
  SessionPoolOptions,
  SessionPoolStatus,
} from './session-pool.js';

export { setIntentProbe, runIntentProbe } from './intent-probes.js';
export type { IntentCheck, IntentProbe } from './intent-probes.js';
export { createdAddresses } from './request-adapter.js';
