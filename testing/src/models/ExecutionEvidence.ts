import type { StateSnapshot } from "./StateSnapshot.js";

export interface ExecutionEvidence {
  id: string;
  testRunId: string;
  testCaseId: string;
  repetitionId: string;
  instanceId: string;
  capturedAt: string;
  toolCalls: ToolCallEvidence[];
  llmTrace?: LLMTraceEvidence;
  transactions?: TransactionEvidence[];
  errors?: ExecutionErrorEvidence[];
  environment?: ExecutionEnvironmentEvidence;
  /** E_2 host steps run on the model's behalf (e.g. execute_txn creating the ticket). */
  hostSteps?: string[];
  /** E_2 firewall placeholder -> real value mappings for this repetition's chat. */
  firewallPlaceholders?: { placeholder: string; value: string; source: string }[];
  timing?: ExecutionTimingEvidence;
  /** Actual state before (after baseline restore) and after the turn. */
  state?: {
    before: StateSnapshot;
    after?: StateSnapshot;
  };
}

export interface ToolCallEvidence {
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result?: unknown;
  status: "success" | "failed" | "cancelled";
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  error?: {
    code?: string;
    message: string;
  };
}

export interface LLMTraceEvidence {
  provider: string;
  model: string;
  turns: {
    turnNumber: number;
    input?: string;
    output?: string;
    startedAt: string;
    completedAt?: string;
  }[];
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface TransactionEvidence {
  transactionId?: string;
  transactionHash?: string;
  chainId: number;
  from?: string;
  to?: string;
  value?: string;
  status:
    | "prepared"
    | "simulated"
    | "awaiting_signature"
    | "submitted"
    | "confirmed"
    | "failed";
  blockNumber?: number;
  receiptStatus?: "success" | "failed";
  simulationResult?: {
    success: boolean;
    error?: string;
  };
}


export interface ExecutionErrorEvidence {
  code?: string;
  message: string;
  stage: string;
  occurredAt: string;
  recoverable: boolean;
}

export interface ExecutionEnvironmentEvidence {
  operatingSystem: string;
  nodeVersion: string;
  frameworkVersion?: string;
  applicationVersion?: string;
  allowedTools?: string[];
  agentModel?: string;
  walletAddress?: string;
}


export interface ExecutionTimingEvidence {
  totalDurationMs: number;
  applicationStartupMs?: number;
  agentExecutionMs?: number;
  stateCaptureMs?: number;
  evaluationMs?: number;
  cleanupMs?: number;
}
