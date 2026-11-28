// autopay.reference-gate.ts
// While autopay is on, transaction proposals are made from the autopay wallet: the host sets `account` (and, when the
// model left it out, `chainId`) on propose_transaction after references are resolved. The model can neither choose
// nor avoid it, and never sees or handles a key: only the wallet's public address goes into the tool call.
//
// On this branch the gate is not told which tool is called, so a proposal is recognised by its shape: a `steps`
// array (only propose_transaction takes one).

import type { ChatScope, ReferenceGate } from '../chat/agent-runtime.js';
import type { AutopayRepository, AutopayWalletRow } from './autopay.repository.js';

export function withAutopayAccount(
  gate: ReferenceGate,
  deps: { readonly repository: AutopayRepository; readonly enabled: boolean; readonly now?: () => number },
): ReferenceGate {
  if (!deps.enabled) return gate;
  const now = deps.now ?? Date.now;
  return {
    ...gate,
    resolveArgs: async (args: Record<string, unknown> | null, scope: ChatScope) => {
      const resolved = await gate.resolveArgs(args, scope);
      if (!resolved.ok || !resolved.args || !Array.isArray(resolved.args['steps'])) return resolved;
      const chainId = resolved.args['chainId'];
      let wallet: AutopayWalletRow | undefined;
      if (typeof chainId === 'number' && Number.isSafeInteger(chainId)) {
        wallet = deps.repository.liveWallet(scope.userId, chainId);
      } else {
        // No chain named: use the user's autopay wallet only if exactly one is on, so it is never a guess.
        const live = deps.repository.liveWallets(scope.userId).filter((w) => deps.repository.liveSession(w.id, now()));
        wallet = live.length === 1 ? live[0] : undefined;
      }
      if (!wallet || !deps.repository.liveSession(wallet.id, now())) return resolved;
      return { ok: true as const, args: { ...resolved.args, chainId: wallet.chainId, account: { type: 'eoa', address: wallet.address } } };
    },
    maskOutput: (text, scope) => gate.maskOutput(text, scope),
  };
}
