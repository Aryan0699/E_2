import { Router } from 'express';
import type { Auth } from '../../auth.js';
import { buildRiskReport } from '../../contracts/risk.js';
import { getArtifact, getLatestArtifact, type ArtifactRecord } from '../../contracts/store.js';
import { authenticate } from '../middleware/authenticate.js';

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ARTIFACT_ID = /^ctr-[0-9a-f-]{36}$/;

function view(a: ArtifactRecord) {
  const untested = Array.isArray(a.reports['untested_requirements']) ? (a.reports['untested_requirements'] as string[]) : [];
  // Custom (AI-generated) contracts carry a vulnerability score and the tests that failed; OpenZeppelin ones do not.
  const risk = a.origin === 'rag' ? buildRiskReport(a.reports, untested) : null;
  return { id: a.id, contractType: a.contractType, origin: a.origin, chainId: a.chainId, createdAt: a.createdAt, sources: a.sources, risk };
}

/** Owner-only read of generated smart contract source stored in contract_artifacts. */
export function contractsRoutes(auth: Auth): Router {
  const router = Router();
  // GET /contracts/latest?sessionId=<chat id>: the newest contract generated in that chat (or anywhere, without it).
  router.get('/latest', authenticate(auth, ['user']), (req, res) => {
    const raw = req.query['sessionId'];
    const sessionId = typeof raw === 'string' && SESSION_ID.test(raw) ? raw : undefined;
    const artifact = getLatestArtifact(req.auth!.session.userId, sessionId);
    if (!artifact) {
      res.status(404).json({ code: 'CONTRACT_NOT_FOUND', message: 'No generated contract found for this chat.' });
      return;
    }
    res.json(view(artifact));
  });
  router.get('/:id', authenticate(auth, ['user']), (req, res) => {
    const id = String(req.params['id']);
    const artifact = ARTIFACT_ID.test(id) ? getArtifact(id, req.auth!.session.userId) : null;
    if (!artifact) {
      res.status(404).json({ code: 'CONTRACT_NOT_FOUND', message: 'Contract not found.' });
      return;
    }
    res.json(view(artifact));
  });
  return router;
}
