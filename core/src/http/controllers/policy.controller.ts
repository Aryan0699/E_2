import type { RequestHandler } from 'express';
import type { AcrossWalletLimitsUpdate, PolicyService, PolicyUpdate } from '../services/policy.service.js';

export function createPolicyController(policy: PolicyService) {
  const get: RequestHandler = (req, res) => {
    res.json({ policy: policy.get(req.auth!.session.userId, req.auth!.session.address) });
  };

  const put: RequestHandler = (req, res) => {
    const result = policy.update(req.auth!.session.userId, req.auth!.session.address, req.body as PolicyUpdate);
    res.status(result.success ? 200 : 422).json(result);
  };

  const getAcrossWallets: RequestHandler = (req, res) => {
    res.json({ limits: policy.getAcrossWallets(req.auth!.session.userId) });
  };

  const putAcrossWallets: RequestHandler = (req, res) => {
    const result = policy.updateAcrossWallets(req.auth!.session.userId, req.body as AcrossWalletLimitsUpdate);
    res.status(result.success ? 200 : 422).json(result);
  };

  return { get, put, getAcrossWallets, putAcrossWallets };
}
