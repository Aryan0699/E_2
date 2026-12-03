import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { analyzeContract, MAX_SOURCE_BYTES, scannerFromEnv, type LlmGuard } from '../../contracts/analyze.js';
import { createRehydrator, type PlaceholderSource } from '../../chat/rehydrate.js';
import type { FirewallInput, FirewallResult } from '../../firewall/index.js';
import { llmFromEnv, withModelCredential } from '../../contracts/llm.js';
import type { ModelCredential } from '../../secrets/api-keys.js';
import type { RequestHandler } from 'express';

type ModelCredentialLookup = (userId: string) => ModelCredential | null;

/** The rest of the request (its LLM calls) runs with the signed-in user's own model key, if they saved one. */
const userModel = (lookup?: ModelCredentialLookup): RequestHandler => (req, _res, next) =>
  withModelCredential(lookup?.(req.auth!.session.userId) ?? null, () => next());
import type { Auth } from '../../auth.js';
import { buildRiskReport, riskSummaryLines } from '../../contracts/risk.js';
import { getArtifact, getLatestArtifact, type ArtifactRecord } from '../../contracts/store.js';
import { checkIntent, MAX_EXPECTED_CHARS } from '../../contracts/intent.js';
import { prepareUserDeploy } from '../../contracts/user_deploy.js';
import { planHash, saveFlow } from '../../contracts/chat_flow_store.js';
import { assertChatOwner } from '../../chat/chat-sessions.js';
import { authenticate } from '../middleware/authenticate.js';

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ARTIFACT_ID = /^ctr-[0-9a-f-]{36}$/;

function view(a: ArtifactRecord) {
  const untested = Array.isArray(a.reports['untested_requirements']) ? (a.reports['untested_requirements'] as string[]) : [];
  // Custom (AI-generated) contracts carry a vulnerability score and the tests that failed; OpenZeppelin ones do not.
  // The user's own code (Deploy flow) carries its security analysis instead of generated-test results.
  const userCode = a.origin === 'user';
  const risk = a.origin === 'rag' ? buildRiskReport(a.reports, untested) : null;
  // The SAME lines the chat shows after the simulation (riskSummaryLines), so Show code can never say something else.
  const riskSummary = risk ? riskSummaryLines(risk) : null;
  return { id: a.id, contractType: a.contractType, origin: a.origin, chainId: a.chainId, createdAt: a.createdAt, sources: a.sources, risk, riskSummary,
    ...(userCode ? { userAnalysis: a.reports['userAnalysis'] ?? null } : {}) };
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

/**
 * POST /contracts/analyze {source, contractName?}: compile + deterministic security scan + ABI-only summary of code the
 * user supplies. The source goes only to the compiler and scanners, never to an LLM, and is not stored or logged.
 * Mounted before the app-wide 32 KB JSON parser, with its own size limit.
 */
export interface AnalyzeFirewall {
  readonly firewall: { run(input: FirewallInput): Promise<FirewallResult> };
  /** Vault reads to put real values back into the summary for the user (never for the model). */
  readonly vault: PlaceholderSource;
}

/**
 * The firewall in front of the summary LLM, per request: its own vault session, so placeholders from this analysis never
 * mix with a chat. Missing firewall = no LLM at all.
 */
function firewallGuard(fw: AnalyzeFirewall | undefined, userId: string, walletAddress: string | undefined): LlmGuard | null {
  // REDACTION DISABLED FOR NOW (pop-up Analyze/intent): text goes to the LLM as is (ABI, expectations; never code).
  // To re-enable, delete the next line and uncomment the firewall block below.
  return { protect: async (text) => ({ text, restore: (s) => s }) };
  // if (!fw) return null;
  // return {
  //   async protect(text) {
  //     const sessionId = `contract-analyze:${randomUUID()}`;
  //     let check: FirewallResult;
  //     try {
  //       check = await fw.firewall.run({ userId, sessionId, prompt: text, source: 'USER', ...(walletAddress ? { walletAddress } : {}) });
  //     } catch {
  //       return null; // firewall unavailable: fail closed (no LLM)
  //     }
  //     if (check.blocked || check.verdict === 'BLOCK' || check.sanitizedPrompt === null) return null;
  //     const rehydrate = createRehydrator(fw.vault, { userId, chatSessionId: sessionId });
  //     return { text: check.sanitizedPrompt, restore: rehydrate };
  //   },
  // };
}

export function contractAnalyzeRoutes(auth: Auth, fw?: AnalyzeFirewall, modelCredential?: ModelCredentialLookup): Router {
  const router = Router();
  const busy = new Set<string>();
  const llm = llmFromEnv();
  const scanner = scannerFromEnv();
  router.post('/', authenticate(auth, ['user']), userModel(modelCredential), express.json({ limit: MAX_SOURCE_BYTES + 4096 }), async (req, res) => {
    const userId = req.auth!.session.userId;
    const body = (req.body ?? {}) as { source?: unknown; contractName?: unknown };
    if (typeof body.source !== 'string' || !body.source.trim()) {
      res.status(400).json({ code: 'INVALID_INPUT', message: 'source is required.' });
      return;
    }
    const contractName = typeof body.contractName === 'string' && /^[A-Za-z_]\w{0,63}$/.test(body.contractName) ? body.contractName : undefined;
    if (busy.has(userId)) {
      res.status(429).json({ code: 'ANALYSIS_IN_PROGRESS', message: 'An analysis is already running; wait for it to finish.' });
      return;
    }
    busy.add(userId);
    try {
      const guard = firewallGuard(fw, userId, req.auth!.session.address);
      const result = await analyzeContract({ source: body.source, ...(contractName ? { contractName } : {}) }, { llm, scanner, guard });
      res.status(result.status === 'analyzed' ? 200 : 422).json(result);
    } catch {
      res.status(500).json({ code: 'ANALYSIS_FAILED', message: 'The contract could not be analyzed.' });
    } finally {
      busy.delete(userId);
    }
  });
  // POST /contracts/analyze/intent {source, expected, contractName?}: does the contract match what the user expects?
  // The LLM sees only the ABI and the user's description; failed checks are explained without the LLM.
  router.post('/intent', authenticate(auth, ['user']), userModel(modelCredential), express.json({ limit: MAX_SOURCE_BYTES + MAX_EXPECTED_CHARS * 4 + 4096 }), async (req, res) => {
    const userId = req.auth!.session.userId;
    const body = (req.body ?? {}) as { source?: unknown; contractName?: unknown; expected?: unknown };
    if (typeof body.source !== 'string' || !body.source.trim() || typeof body.expected !== 'string' || !body.expected.trim()) {
      res.status(400).json({ code: 'INVALID_INPUT', message: 'source and expected are required.' });
      return;
    }
    const contractName = typeof body.contractName === 'string' && /^[A-Za-z_]\w{0,63}$/.test(body.contractName) ? body.contractName : undefined;
    if (busy.has(userId)) {
      res.status(429).json({ code: 'ANALYSIS_IN_PROGRESS', message: 'An analysis is already running; wait for it to finish.' });
      return;
    }
    busy.add(userId);
    try {
      const guard = firewallGuard(fw, userId, req.auth!.session.address);
      const result = await checkIntent({ source: body.source, expected: body.expected, ...(contractName ? { contractName } : {}) }, { llm, scanner, guard });
      res.status(result.status === 'checked' ? 200 : 422).json(result);
    } catch {
      res.status(500).json({ code: 'ANALYSIS_FAILED', message: 'The contract could not be checked.' });
    } finally {
      busy.delete(userId);
    }
  });
  return router;
}

/**
 * POST /contracts/deploy/prepare {source, sessionId, contractName?, constructorArgs?}: security-checks the user's own
 * code and stores it as the chat's deployable contract; the chat then deploys it (simulation + approval). Owner and
 * chain come from the signed-in wallet session, never from the request body.
 */
export function contractDeployRoutes(auth: Auth, fw?: AnalyzeFirewall, modelCredential?: ModelCredentialLookup): Router {
  const router = Router();
  const busy = new Set<string>();
  const llm = llmFromEnv();
  const scanner = scannerFromEnv();
  router.post('/prepare', authenticate(auth, ['user']), userModel(modelCredential), express.json({ limit: MAX_SOURCE_BYTES + 16 * 1024 }), async (req, res) => {
    const session = req.auth!.session;
    const body = (req.body ?? {}) as { source?: unknown; contractName?: unknown; sessionId?: unknown; constructorArgs?: unknown };
    if (typeof body.source !== 'string' || !body.source.trim() || typeof body.sessionId !== 'string' || !SESSION_ID.test(body.sessionId)) {
      res.status(400).json({ code: 'INVALID_INPUT', message: 'source and sessionId are required.' });
      return;
    }
    try {
      assertChatOwner(body.sessionId, session.userId);
    } catch {
      res.status(404).json({ code: 'CHAT_NOT_FOUND', message: 'Chat not found.' });
      return;
    }
    const contractName = typeof body.contractName === 'string' && /^[A-Za-z_]\w{0,63}$/.test(body.contractName) ? body.contractName : undefined;
    const constructorArgs = Array.isArray(body.constructorArgs) ? body.constructorArgs.slice(0, 32) : undefined;
    if (busy.has(session.userId)) {
      res.status(429).json({ code: 'ANALYSIS_IN_PROGRESS', message: 'A check is already running; wait for it to finish.' });
      return;
    }
    busy.add(session.userId);
    try {
      const result = await prepareUserDeploy({
        source: body.source, ...(contractName ? { contractName } : {}), ...(constructorArgs ? { constructorArgs } : {}),
        chainId: session.chainId, owner: session.address, userId: session.userId, sessionId: body.sessionId,
      }, { llm, scanner, guard: firewallGuard(fw, session.userId, session.address), allowOnMainnet: process.env['CONTRACT_RAG_MAINNET'] === 'on' });
      // Same confirmation gate as the chat: the plan is pinned by hash, and only the user's "yes" in this chat
      // (the Deploy button sends it) lets the agent's deploy tool queue it.
      const artifact = result.status === 'ready' && result.artifactId ? getArtifact(result.artifactId, session.userId) : null;
      if (artifact) {
        saveFlow({ sessionId: body.sessionId, userId: session.userId, kind: 'deploy', stage: 'awaiting_confirm', source: body.source,
          contractName: result.contractName ?? null, artifactId: artifact.id, codeHash: planHash(artifact.steps), contextText: null });
      }
      res.status(result.status === 'ready' || result.status === 'needs_args' ? 200 : 422).json(result);
    } catch {
      res.status(500).json({ code: 'DEPLOY_PREPARE_FAILED', message: 'The contract could not be prepared for deployment.' });
    } finally {
      busy.delete(session.userId);
    }
  });
  return router;
}
