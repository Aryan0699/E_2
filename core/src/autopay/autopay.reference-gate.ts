// Select an execution wallet only for a prompt explicitly authorized for Autopay.
import type { ChatScope, ReferenceGate } from '../chat/agent-runtime.js';
import type { AutopayRepository, AutopayWalletRow } from './autopay.repository.js';

type Dependencies = {
  readonly repository: AutopayRepository;
  readonly enabled: boolean;
  readonly now?: () => number;
};

/** The same authoritative selection is used before queue preparation and inside MCP account validation. */
export function selectAutopayWallet(scope: ChatScope, chainId: number | undefined, deps: Dependencies): AutopayWalletRow | undefined {
  if (!deps.enabled || scope.executionMode !== 'autopay' || !scope.autopaySessionRef) return undefined;
  const session = deps.repository.sessionById(scope.autopaySessionRef);
  if (!session || session.userId !== scope.userId) return undefined;
  const wallet = deps.repository.walletById(session.walletId);
  if (!wallet || wallet.userId !== scope.userId || wallet.archivedAt !== null
    || (chainId !== undefined && wallet.chainId !== chainId)) return undefined;
  const live = deps.repository.liveSession(wallet.id, (deps.now ?? Date.now)());
  return live?.id === session.id ? wallet : undefined;
}

export function withAutopayAccount(gate: ReferenceGate, deps: Dependencies): ReferenceGate {
  return {
    ...gate,
    // Pass toolName through: the gate's contract-tool rules (literal names, names in contract text) depend on it.
    async resolveArgs(args, scope, toolName) {
      const resolved = await gate.resolveArgs(args, scope, toolName);
      if (!resolved.ok || !resolved.args || !Array.isArray(resolved.args.steps) || scope.executionMode !== 'autopay') return resolved;
      const chainId = resolved.args.chainId;
      const wallet = selectAutopayWallet(scope, typeof chainId === 'number' ? chainId : undefined, deps);
      if (!wallet) return {
        ok: false, code: 'AUTOPAY_SESSION_INVALID',
        message: 'This request needs an active Autopay session for its network. Nothing was sent.',
      };
      return { ok: true, args: { ...resolved.args, chainId: wallet.chainId, account: { type: 'eoa', address: wallet.address } } };
    },
    maskOutput: (text, scope) => gate.maskOutput(text, scope),
  };
}
