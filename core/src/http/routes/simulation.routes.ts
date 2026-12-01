import { Router } from 'express';
import type { Auth } from '../../auth.js';
import { query, queryOne } from '../../db/index.js';
import { getSimulationResult } from '../../repositories/orchestrator-runs/index.js';
import { authenticate } from '../middleware/authenticate.js';
import type { AttemptSnapshot, IntentReview } from '../../transactions/intent-review.js';

/** Owner-only preview. Raw simulation data is never published before intent approval. */
export function simulationRoutes(auth: Auth): Router {
  const router = Router();

  /**
   * Prepared-only (dry-run) requests for Activity: simulated and reviewed, but never proposed or sent.
   * Newest first, at most 100. Only summary fields; the full preview stays at GET /:id.
   */
  router.get('/', authenticate(auth, ['user']), (req, res) => {
    const userId = req.auth!.session.userId;
    const rows = query<{ simulation_id: string; session_id: string; wallet_address: string; chain_id: number;
      snapshot_json: string; review_json: string | null; created_at: number; updated_at: number }>(
      `SELECT simulation_id, session_id, wallet_address, chain_id, snapshot_json, review_json, created_at, updated_at
       FROM transaction_attempts
       WHERE user_id = ? AND status = 'dry_run' AND simulation_id IS NOT NULL
       ORDER BY updated_at DESC LIMIT 100`, [userId]);
    const prepared = rows.flatMap((row) => {
      const review = row.review_json ? JSON.parse(row.review_json) as IntentReview : undefined;
      if (review?.decision !== 'approve') return [];
      const record = getSimulationResult(row.simulation_id);
      if (!record || record.userId !== userId) return [];
      const snapshot = JSON.parse(row.snapshot_json) as AttemptSnapshot;
      const simulation = record.final.simulation;
      return [{
        simulationId: row.simulation_id,
        chatId: row.session_id,
        walletAddress: row.wallet_address,
        chainId: row.chain_id,
        status: record.result.status,
        reasonCode: 'reasonCode' in record.result ? record.result.reasonCode : null,
        items: snapshot.items.map(({ position, transaction }) => ({ position, to: transaction.to, value: transaction.value, data: transaction.data })),
        gasCost: simulation?.total.gasCost ?? null,
        maxGasCost: simulation?.total.maxGasCost ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }];
    });
    res.json({ prepared });
  });

  router.get('/:id', authenticate(auth, ['user']), (req, res) => {
    const id = String(req.params['id']);
    const row = queryOne<{ review_json: string; snapshot_json: string }>(
      `SELECT review_json, snapshot_json FROM transaction_attempts WHERE simulation_id = ? AND user_id = ?
       AND status IN ('dry_run', 'approved', 'published')`, [id, req.auth!.session.userId]);
    const record = row ? getSimulationResult(id) : undefined;
    const review = row ? JSON.parse(row.review_json) as IntentReview : undefined;
    if (!record || record.userId !== req.auth!.session.userId || review?.decision !== 'approve') {
      res.status(404).json({ code: 'SIMULATION_NOT_FOUND', message: 'No reviewed simulation found.' });
      return;
    }
    const snapshot = JSON.parse(row!.snapshot_json) as AttemptSnapshot;
    res.json({ simulationId: id, chainId: record.intent?.chainId ?? null, account: record.intent?.account ?? null, mode: review.mode, warnings: review.warnings ?? [],
      status: record.result.status, reasonCode: 'reasonCode' in record.result ? record.result.reasonCode : null,
      simulation: record.final.simulation ?? null, exclusions: record.final.droppedSteps?.map(({ stepIndex, reasonCode }) => ({ stepIndex, reasonCode })) ?? [],
      items: snapshot.items.map(({ position, transaction }) => ({ position, ...transaction })) });
  });
  return router;
}
