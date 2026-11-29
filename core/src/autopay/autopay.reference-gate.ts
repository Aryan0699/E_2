// autopay.reference-gate.ts
// While autopay is on, transaction proposals are made from the autopay wallet: the host sets `account` on
// propose_transaction / simulate_transaction after references are resolved. The model can neither choose nor avoid
// it, and never sees or handles a key: only the wallet's public address goes into the tool call.

import type { ChatScope, ReferenceGate } from '../chat/agent-runtime.js';
import type { AutopayRepository } from './autopay.repository.js';

const ACCOUNT_TOOLS: ReadonlySet<string> = new Set(['propose_transaction', 'simulate_transaction']);

export function withAutopayAccount(
  gate: ReferenceGate,
  deps: { readonly repository: AutopayRepository; readonly enabled: boolean; readonly now?: () => number },
): ReferenceGate {
  if (!deps.enabled) return gate;
  const now = deps.now ?? Date.now;
  return {
    ...gate,
    resolveArgs: async (args, scope: ChatScope, toolName) => {
      const resolved = await gate.resolveArgs(args, scope, toolName);
      if (!resolved.ok || !toolName || !ACCOUNT_TOOLS.has(toolName) || !resolved.args) return resolved;
      const chainId = resolved.args['chainId'];
      if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId)) return resolved;
      const wallet = deps.repository.liveWallet(scope.userId, chainId);
      if (!wallet || !deps.repository.liveSession(wallet.id, now())) return resolved;
      return { ok: true, args: { ...resolved.args, account: { type: 'eoa', address: wallet.address } } };
    },
    maskOutput: (text, scope) => gate.maskOutput(text, scope),
  };
}
