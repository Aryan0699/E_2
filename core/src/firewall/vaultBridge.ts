import type { Logger } from '../logger/logger.js';
import { VaultError, type VaultRepository } from '../repositories/vault/index.js';
import { WorkerRpcError } from './errors.js';
import { VaultResolveParams } from './protocol.js';
import type { PythonWorker } from './pythonWorker.js';

/**
 * Serves the worker's Stage-4 `vault.resolve` calls from the core-owned vault.
 * The SQLite transaction commits before the response is sent, so Python only
 * builds `sanitized_prompt` from placeholders that are already persisted.
 */
export function registerVaultBridge(worker: PythonWorker, vault: VaultRepository, logger: Logger): void {
  const log = logger.child({ module: 'firewall.vault-bridge' });

  worker.registerHandler('vault.resolve', (params) => {
    const parsed = VaultResolveParams.safeParse(params);
    if (!parsed.success) {
      log.error({ issues: parsed.error.issues.length }, 'invalid vault.resolve params from worker');
      throw new WorkerRpcError('INVALID_PARAMS');
    }
    const identities = parsed.data.identities.map((i) => ({
      userId: i.user_id,
      sessionId: i.session_id,
      promptId: i.prompt_id,
      source: i.source,
      category: i.category,
      normalizedValue: i.normalized_value,
      ...(i.wallet_address !== undefined ? { walletAddress: i.wallet_address } : {}),
      ...(i.display_value !== undefined ? { displayValue: i.display_value } : {}),
    }));
    log.debug({ count: identities.length, promptId: identities[0]?.promptId }, 'vault.resolve received');

    try {
      const mappings = vault.resolveMappings(identities);
      return {
        mappings: mappings.map((m) => ({
          placeholder_name: m.placeholderName,
          placeholder_value: m.placeholderValue,
          created_at: m.createdAt,
        })),
      };
    } catch (error) {
      if (error instanceof VaultError) throw new WorkerRpcError(error.code);
      throw error;
    }
  });
}
