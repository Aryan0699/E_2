import { Router } from 'express';
import type { Auth } from '../../auth.js';
import { queryOne } from '../../db/index.js';
import { getSimulationResult } from '../../repositories/orchestrator-runs/index.js';
import { authenticate } from '../middleware/authenticate.js';
import type { AttemptSnapshot, IntentReview } from '../../transactions/intent-review.js';

/** Owner-only preview. Raw simulation data is never published before intent approval. */
export function simulationRoutes(auth: Auth): Router {
  const router = Router();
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
