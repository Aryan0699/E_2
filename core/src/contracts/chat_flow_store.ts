// chat_flow_store.ts
// In-chat Analyze / Deploy state. The user's code is stored ONLY here; it is never put in agent history and never
// sent to an LLM. See migration 36.

import { keccak256, toHex } from 'viem';

import { execute, query, queryOne } from '../db/index.js';
import type { PlannedStep } from './build.js';

export type FlowKind = 'analyze' | 'deploy';
export type FlowStage = 'awaiting_expected' | 'offer_fix' | 'fixing' | 'awaiting_args' | 'awaiting_confirm' | 'confirmed' | 'done';

export interface ContractFlow {
  readonly sessionId: string;
  readonly userId: string;
  readonly kind: FlowKind;
  readonly stage: FlowStage;
  readonly source: string;
  readonly contractName: string | null;
  readonly artifactId: string | null;
  readonly codeHash: string | null;
  /** 'fixing': the custom-generation job building the corrected contract. */
  readonly jobId?: string | null;
  /** Firewall-sanitized description for the agent (no code, placeholders instead of private values). */
  readonly contextText: string | null;
}

type Row = Record<string, string | number | null>;
const fromRow = (r: Row): ContractFlow => ({
  sessionId: String(r['session_id']), userId: String(r['user_id']), kind: r['kind'] as FlowKind, stage: r['stage'] as FlowStage,
  source: String(r['source']), contractName: r['contract_name'] === null ? null : String(r['contract_name']),
  artifactId: r['artifact_id'] === null ? null : String(r['artifact_id']), codeHash: r['code_hash'] === null ? null : String(r['code_hash']),
  jobId: r['job_id'] === null || r['job_id'] === undefined ? null : String(r['job_id']),
  contextText: r['context_text'] === null ? null : String(r['context_text']),
});

/** One flow per chat: starting a new one replaces the previous. */
export function saveFlow(f: ContractFlow, now = Date.now()): void {
  execute(
    `INSERT INTO contract_chat_flows (session_id, user_id, kind, stage, source, contract_name, artifact_id, code_hash, job_id, context_text, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(session_id) DO UPDATE SET kind = excluded.kind, stage = excluded.stage,
       source = excluded.source, contract_name = excluded.contract_name, artifact_id = excluded.artifact_id,
       code_hash = excluded.code_hash, job_id = excluded.job_id, context_text = excluded.context_text, updated_at = excluded.updated_at
     WHERE contract_chat_flows.user_id = excluded.user_id`,
    [f.sessionId, f.userId, f.kind, f.stage, f.source, f.contractName, f.artifactId, f.codeHash, f.jobId ?? null, f.contextText, now, now],
  );
}

/** Only the owner's flow is ever returned. */
export function getFlow(userId: string, sessionId: string): ContractFlow | null {
  const r = queryOne<Row>('SELECT * FROM contract_chat_flows WHERE session_id = ? AND user_id = ?', [sessionId, userId]);
  return r ? fromRow(r) : null;
}

export function setFlowStage(userId: string, sessionId: string, stage: FlowStage): void {
  execute('UPDATE contract_chat_flows SET stage = ?, updated_at = ? WHERE session_id = ? AND user_id = ?', [stage, Date.now(), sessionId, userId]);
}

/** The exact deploy plan (targets + calldata, which embeds the bytecode and constructor values). */
export function planHash(steps: readonly PlannedStep[]): string {
  return keccak256(toHex(JSON.stringify(steps.map((s) => [s.kind, s.to.toLowerCase(), s.data.toLowerCase()]))));
}

/**
 * A user-supplied artifact may be queued only after the user confirmed THIS exact plan in this chat, and only if the
 * stored plan still hashes to what they confirmed.
 */
export function userDeployAllowed(userId: string, sessionId: string, artifactId: string, steps: readonly PlannedStep[]): boolean {
  const f = getFlow(userId, sessionId);
  return !!f && f.kind === 'deploy' && f.stage === 'confirmed' && f.artifactId === artifactId && f.codeHash === planHash(steps);
}

export function appendFlowMessage(userId: string, sessionId: string, role: 'user' | 'assistant', content: string, now = Date.now()): void {
  execute('INSERT INTO contract_chat_messages (session_id, user_id, role, content, created_at) VALUES (?,?,?,?,?)', [sessionId, userId, role, content, now]);
  // Keep the chat "recently active", or a contract-only chat sinks out of the chat list and cannot be reopened.
  execute('UPDATE agent_sessions SET updated_at = ? WHERE id = ? AND user_id = ? AND updated_at < ?', [now, sessionId, userId, now]);
}

export function flowMessages(userId: string, sessionId: string): { role: 'user' | 'assistant'; content: string; createdAt: number }[] {
  return query<Row>('SELECT role, content, created_at FROM contract_chat_messages WHERE session_id = ? AND user_id = ? ORDER BY id', [sessionId, userId])
    .map((r) => ({ role: r['role'] as 'user' | 'assistant', content: String(r['content']), createdAt: Number(r['created_at']) }));
}
