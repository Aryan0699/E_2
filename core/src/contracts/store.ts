// store.ts
// Persistence for the contract pipeline: artifacts, RAG build jobs, the routing-experiment log, and the one read of
// chat history the intent checks need (the user's own words for the current request).

import { execute, query, queryOne } from '../db/index.js';
import type { Expectations, PlannedStep } from './build.js';
import type { CompiledContract } from './compile.js';

export interface ArtifactRecord {
  readonly id: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly chainId: number;
  readonly ownerAddress: string;
  readonly origin: 'openzeppelin' | 'rag' | 'user';
  readonly contractType: string;
  readonly spec: unknown;
  readonly sources: Record<string, string>;
  readonly contracts: Record<string, CompiledContract>;
  readonly steps: readonly PlannedStep[];
  readonly expectations: Expectations;
  readonly reports: Record<string, unknown>;
  readonly createdAt: number;
  /** The chat turn this artifact was built in, so its report card can open exactly this contract. */
  readonly turnId?: string | null;
}

export function saveArtifact(a: ArtifactRecord): void {
  execute(
    `INSERT INTO contract_artifacts (id, user_id, session_id, chain_id, owner_address, origin, contract_type, spec_json,
       sources_json, contracts_json, steps_json, expectations_json, reports_json, created_at, turn_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [a.id, a.userId, a.sessionId, a.chainId, a.ownerAddress.toLowerCase(), a.origin, a.contractType, JSON.stringify(a.spec),
      JSON.stringify(a.sources), JSON.stringify(a.contracts), JSON.stringify(a.steps), JSON.stringify(a.expectations),
      JSON.stringify(a.reports), a.createdAt, a.turnId ?? null],
  );
}

type ArtifactRow = Record<string, string | number>;
function fromRow(r: ArtifactRow): ArtifactRecord {
  return {
    id: String(r['id']), userId: String(r['user_id']), sessionId: String(r['session_id']), chainId: Number(r['chain_id']),
    ownerAddress: String(r['owner_address']), origin: r['origin'] as ArtifactRecord['origin'], contractType: String(r['contract_type']),
    spec: JSON.parse(String(r['spec_json'])), sources: JSON.parse(String(r['sources_json'])),
    contracts: JSON.parse(String(r['contracts_json'])), steps: JSON.parse(String(r['steps_json'])),
    expectations: JSON.parse(String(r['expectations_json'])), reports: JSON.parse(String(r['reports_json'])),
    createdAt: Number(r['created_at']),
    turnId: r['turn_id'] === undefined || r['turn_id'] === null ? null : String(r['turn_id']),
  };
}

/**
 * The artifact built in one chat turn. The report card under an assistant reply uses this, so an older report in the
 * same chat keeps opening its own contract instead of whatever was generated last.
 */
export function getArtifactByTurn(userId: string, sessionId: string, turnId: string): ArtifactRecord | null {
  const row = queryOne<ArtifactRow>(
    'SELECT * FROM contract_artifacts WHERE user_id = ? AND session_id = ? AND turn_id = ? ORDER BY created_at DESC LIMIT 1',
    [userId, sessionId, turnId],
  );
  return row ? fromRow(row) : null;
}

/** turn id -> artifact id for a chat, so one history read can tag every reply that has a report. */
export function artifactIdsByTurn(userId: string, sessionId: string): Record<string, string> {
  const rows = query<{ id: string; turn_id: string | null }>(
    'SELECT id, turn_id FROM contract_artifacts WHERE user_id = ? AND session_id = ? AND turn_id IS NOT NULL ORDER BY created_at',
    [userId, sessionId],
  );
  const out: Record<string, string> = {};
  for (const row of rows) if (row.turn_id) out[row.turn_id] = row.id;
  return out;
}

/** Only the owner's artifacts are ever returned. */
export function getArtifact(id: string, userId: string): ArtifactRecord | null {
  const row = queryOne<ArtifactRow>('SELECT * FROM contract_artifacts WHERE id = ? AND user_id = ?', [id, userId]);
  return row ? fromRow(row) : null;
}

/** The caller's most recently generated contract, optionally limited to one chat session. Only the owner's. */
export function getLatestArtifact(userId: string, sessionId?: string): ArtifactRecord | null {
  const row = sessionId
    ? queryOne<ArtifactRow>('SELECT * FROM contract_artifacts WHERE user_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 1', [userId, sessionId])
    : queryOne<ArtifactRow>('SELECT * FROM contract_artifacts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [userId]);
  return row ? fromRow(row) : null;
}

/** The artifact whose deploy plan creates this address (used by the simulator probe). */
export function findArtifactByCreatedAddress(address: string): ArtifactRecord | null {
  const needle = `%"creates":"${address.toLowerCase()}"%`;
  const rows = query<ArtifactRow>('SELECT * FROM contract_artifacts WHERE lower(steps_json) LIKE ? ORDER BY created_at DESC LIMIT 1', [needle]);
  return rows[0] ? fromRow(rows[0]) : null;
}

export interface BuildJob {
  readonly id: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly chainId: number;
  readonly status: 'queued' | 'running' | 'failed' | 'succeeded';
  readonly stage: string | null;
  readonly failure: { stage: string; code: string; message: string } | null;
  readonly request: unknown;
  readonly artifactId: string | null;
}

export function saveJob(job: BuildJob, now = Date.now()): void {
  execute(
    `INSERT INTO contract_build_jobs (id, user_id, session_id, chain_id, status, stage, failure_json, request_json, artifact_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, stage = excluded.stage, failure_json = excluded.failure_json,
       artifact_id = excluded.artifact_id, updated_at = excluded.updated_at`,
    [job.id, job.userId, job.sessionId, job.chainId, job.status, job.stage, job.failure ? JSON.stringify(job.failure) : null,
      JSON.stringify(job.request), job.artifactId, now, now],
  );
}

export function getJob(id: string, userId: string): BuildJob | null {
  const r = queryOne<Record<string, string | number | null>>('SELECT * FROM contract_build_jobs WHERE id = ? AND user_id = ?', [id, userId]);
  if (!r) return null;
  return {
    id: String(r['id']), userId: String(r['user_id']), sessionId: String(r['session_id']), chainId: Number(r['chain_id']),
    status: r['status'] as BuildJob['status'], stage: r['stage'] === null ? null : String(r['stage']),
    failure: r['failure_json'] ? JSON.parse(String(r['failure_json'])) : null, request: JSON.parse(String(r['request_json'])),
    artifactId: r['artifact_id'] === null ? null : String(r['artifact_id']),
  };
}

export function logRouting(entry: {
  mode: string; tool: string; userId: string; sessionId: string; userText: string;
  spec: unknown; decision: unknown; intent: unknown;
}): void {
  execute(
    `INSERT INTO contract_routing_log (mode, tool, user_id, session_id, user_text, spec_json, decision_json, intent_json, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [entry.mode, entry.tool, entry.userId, entry.sessionId, entry.userText, entry.spec === null ? null : JSON.stringify(entry.spec),
      JSON.stringify(entry.decision), entry.intent === null ? null : JSON.stringify(entry.intent), Date.now()],
  );
}

/**
 * The user's own (firewall-sanitized) words for the request in progress in this chat: the run's first message plus
 * every clarification answer. Null when the chat is not the user's or no request is in progress.
 */
export function currentUserRequest(userId: string, chatSessionId: string): string | null {
  const run = queryOne<{ id: string; user_message: string }>(
    `SELECT r.id, r.user_message FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id
     WHERE r.session_id = ? AND s.user_id = ? AND r.status IN ('running', 'waiting')
     ORDER BY r.started_at DESC LIMIT 1`,
    [chatSessionId, userId],
  );
  if (!run) return null;
  // Each clarification answer WITH the question it answers ("the second option" means nothing on its own), so the
  // requirement extraction, the generator and its tests all build the interpretation the user chose.
  const rows = query<{ role: string; content: string }>(
    'SELECT role, content FROM agent_messages WHERE run_id = ? ORDER BY id',
    [run.id],
  );
  const parts = [run.user_message];
  let pending: string | null = null;
  let first = true;
  for (const m of rows) {
    if (m.role === 'user' && first && m.content === run.user_message) { first = false; continue; }
    if (m.role === 'assistant') { pending = m.content; continue; }
    if (m.role === 'user') {
      parts.push(pending ? `Clarification. Question: ${pending.replace(/\s+/g, ' ').slice(0, 600)}\nAnswer (authoritative): ${m.content}` : m.content);
      pending = null;
    }
  }
  return parts.join('\n');
}
