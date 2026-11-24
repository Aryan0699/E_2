// vault-resolver.ts
// The resolve step for chat tool calls: firewall placeholder → value → a row in the vault's
// tool_resolutions (the table ReferenceResolver reads for transfers). Same rules as the
// resolve tool (core/src/tools/resolve_tool), which isn't imported because it is built with
// looser compiler settings than core:
//   - direct categories use the value the firewall stored ("vault_direct");
//   - ethereum_name is looked up with ENS on mainnet ("ens");
//   - anything else (e.g. contact names, no address book yet) stays unresolved.

import { createPublicClient, http, type PublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';
import { getLogger, type Logger } from '../logger/logger.js';
import type { Category } from '../repositories/vault/index.js';
import type { VaultRepository } from '../repositories/vault/index.js';
import type { ResolveResponse } from '../tools/resolve_tool/src/types.js';
import type { Resolver } from './reference-gate.js';

const DIRECT: ReadonlySet<Category> = new Set(['number', 'phone_number', 'email_id', 'public_address', 'transaction_hash']);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export type EnsLookup = (name: string) => Promise<string | null>;

/** ENS lookup over a mainnet RPC; null when the name has no address or the lookup fails. */
export function ensLookup(rpcUrl: string | undefined, client?: PublicClient): EnsLookup | null {
  if (!rpcUrl && !client) return null;
  const c = client ?? createPublicClient({ chain: mainnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 1 }) });
  return async (name) => {
    try {
      return (await c.getEnsAddress({ name: normalize(name.trim()) })) ?? null;
    } catch {
      return null;
    }
  };
}

function response(partial: Partial<ResolveResponse>): ResolveResponse {
  return {
    requestId: '', status: 'ERROR', placeholder: null, tag: null, resolvedPlaceholder: null, resolver: null,
    unresolvedReason: null, warnings: [], errorCode: null, ...partial,
  };
}

export interface VaultResolverOptions {
  readonly logger?: Logger;
}

export function createVaultResolver(
  vault: Pick<VaultRepository, 'findMappingsByName' | 'recordResolutions'>,
  ens: EnsLookup | null,
  options: VaultResolverOptions = {},
): Resolver {
  const log = options.logger ?? getLogger().child({ module: 'vault-resolver' });
  return {
    async call({ placeholder, tag }, context) {
      const base = { placeholder, tag };
      try {
        const mapping = vault.findMappingsByName(context, [placeholder])[0];
        if (!mapping) return response({ ...base, status: 'UNRESOLVED', unresolvedReason: 'PLACEHOLDER_NOT_FOUND' });
        if (mapping.tag !== tag) return response({ ...base, errorCode: 'PLACEHOLDER_CATEGORY_MISMATCH' });

        let value: string | null = null;
        let resolver = 'vault_direct';
        if (DIRECT.has(mapping.tag)) {
          value = mapping.placeholder_value;
        } else if (mapping.tag === 'ethereum_name' && ens) {
          const address = await ens(mapping.placeholder_value);
          value = address && ADDRESS.test(address) ? address.toLowerCase() : null;
          resolver = 'ens';
        }
        if (!value) return response({ ...base, status: 'UNRESOLVED', unresolvedReason: 'NO_TRUSTED_RESOLUTION' });

        const [row] = vault.recordResolutions(context, [{ sourcePlaceholder: placeholder, tag: mapping.tag, resolvedValue: value, resolver }]);
        return response({ ...base, status: 'SUCCESS', resolvedPlaceholder: row!.resolved_placeholder, resolver: row!.resolver });
      } catch (err) {
        log.warn({ errorCode: 'RESOLVE_FAILED', err }, 'vault resolution failed');
        return response({ ...base, errorCode: 'RESOLVE_FAILED' });
      }
    },
  };
}
