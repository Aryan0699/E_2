import { z } from 'zod';
import { createPublicClient, fallback, http, type PublicClient } from 'viem';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';
import { getContact } from '../../phonebook/database.js';
import type { VaultRepository } from '../../repositories/vault/index.js';
import type { ToolContext } from '../define_tool.js';
import { ToolError, invalidInput, throwIfAborted, abortable } from '../utils/errors.js';
import { getPublicClient } from './read_chain_tool/src/clients/viem-client.js';

export const ResolveMcpSchema = z.object({
  name: z.string().trim().min(1).max(256),
  chainId: z.number().int().positive().optional(),
}).strict();
export type ResolveMcpInput = z.infer<typeof ResolveMcpSchema>;

export interface ResolveIdentity {
  userId: string;
  sessionId: string;
  walletAddress: string;
}

export interface ResolveMcpRuntime {
  getIdentity(): ResolveIdentity;
  getVault(): Pick<VaultRepository, 'findMappingsByName' | 'addPhonebookAddress'>;
  getContact(userId: string, name: string): { address: string } | undefined;
  isBlocked?(userId: string, address: string): boolean;
  resolveEns?(
    name: string,
    options?: { targetChainId?: number | undefined; signal?: AbortSignal | undefined },
  ): Promise<{ address: `0x${string}` | null; isChainSpecific: boolean; error?: 'INVALID_NAME' | 'RPC_ERROR' }>;
}

let runtime: ResolveMcpRuntime | undefined;
export function configureResolveMcpRuntime(value: ResolveMcpRuntime): void { runtime = value; }
export function resetResolveMcpRuntimeForTests(): void { runtime = undefined; }

let defaultEnsClient: PublicClient | undefined;

function getFallbackEnsClient(): PublicClient {
  if (!defaultEnsClient) {
    const configuredUrl = process.env.RPC_URL_1?.trim() || process.env.MAINNET_RPC_URL?.trim();
    const urls = [
      configuredUrl,
      'https://1rpc.io/eth',
      'https://ethereum.publicnode.com',
    ].filter((u): u is string => Boolean(u));

    defaultEnsClient = createPublicClient({
      chain: mainnet,
      transport: fallback(
        urls.map((u) => http(u, { timeout: 10_000, retryCount: 2 })),
      ),
    });
  }
  return defaultEnsClient;
}

function getMainnetEnsClient(): PublicClient {
  try {
    return getPublicClient(1);
  } catch {
    return getFallbackEnsClient();
  }
}

export async function resolveEnsAddress(
  name: string,
  options: { targetChainId?: number | undefined; signal?: AbortSignal | undefined } = {},
): Promise<{ address: `0x${string}` | null; isChainSpecific: boolean; error?: 'INVALID_NAME' | 'RPC_ERROR' }> {
  let normalized: string;
  try {
    normalized = normalize(name.trim());
  } catch {
    return { address: null, isChainSpecific: false, error: 'INVALID_NAME' };
  }

  const primaryClient = getMainnetEnsClient();
  const { targetChainId, signal } = options;

  const resolveWithClient = async (client: PublicClient) => {
    if (targetChainId && targetChainId !== 1) {
      const coinType = BigInt((0x80000000 | targetChainId) >>> 0);
      const chainAddr = await abortable(
        client.getEnsAddress({ name: normalized, coinType, gatewayUrls: [] }),
        signal,
      );
      if (chainAddr) {
        return { address: chainAddr as `0x${string}`, isChainSpecific: true };
      }
    }

    const l1Addr = await abortable(
      client.getEnsAddress({ name: normalized, gatewayUrls: [] }),
      signal,
    );
    return { address: (l1Addr as `0x${string}`) ?? null, isChainSpecific: false };
  };

  try {
    throwIfAborted(signal);
    try {
      return await resolveWithClient(primaryClient);
    } catch (err) {
      if (signal?.aborted) throw err;
      const fallbackClient = getFallbackEnsClient();
      if (primaryClient !== fallbackClient) {
        return await resolveWithClient(fallbackClient);
      }
      throw err;
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return { address: null, isChainSpecific: false, error: 'RPC_ERROR' };
  }
}

const CONTACT_REFERENCE = /^<(?:PlaceholderContactName|Placeholder_(?:ContactName|Name|Contact_name))[1-9]\d*>$/;
const PERSON_REFERENCE = /^<(?:PlaceholderName|Placeholder_PersonName)[1-9]\d*>$/;
const ETH_NAME_REFERENCE = /^<Placeholder_Eth_name[1-9]\d*>$/;
const ANY_REFERENCE = /^<[^<>]+>$/;
const ONLY_NAMES = 'This tool resolves contact and ENS placeholders or ENS names.';
const NOT_FOUND_PHONEBOOK = 'No such name found in phonebook, ask user explicitly the wallet address or ens name';
const ASK_FOR_DESTINATION = 'Ask user for ENS name or wallet address';

export async function resolveMcp(input: ResolveMcpInput, ctx: ToolContext = {}): Promise<{ status: string; placeholder?: string; message?: string }> {
  const parsed = ResolveMcpSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);
  if (!runtime) throw new ToolError('INTERNAL_ERROR', 'Resolve tool is not configured on this server.');
  const identity = runtime.getIdentity();
  if (!/^0x[0-9a-fA-F]{40}$/.test(identity.walletAddress)) {
    throw new ToolError('INTERNAL_ERROR', 'A connected wallet is required for contact resolution.');
  }
  const inputName = parsed.data.name;
  if (PERSON_REFERENCE.test(inputName)) {
    return { status: 'NEEDS_INPUT', message: ASK_FOR_DESTINATION };
  }
  if (ANY_REFERENCE.test(inputName) && !CONTACT_REFERENCE.test(inputName) && !ETH_NAME_REFERENCE.test(inputName)) {
    return { status: 'UNSUPPORTED_INPUT', message: ONLY_NAMES };
  }

  const isEnsInput = ETH_NAME_REFERENCE.test(inputName) || inputName.includes('.') || inputName.toLowerCase().endsWith('.eth');

  if (isEnsInput) {
    let ensName = inputName;
    if (ETH_NAME_REFERENCE.test(inputName)) {
      const row = runtime.getVault().findMappingsByName(
        { userId: identity.userId, sessionId: identity.sessionId, source: 'USER' }, [inputName],
      )[0];
      if (!row || row.tag !== 'ethereum_name') {
        return { status: 'NOT_FOUND', message: `No ENS name found for "${inputName}".` };
      }
      ensName = row.placeholder_value;
    }

    const ensResolver = runtime.resolveEns ?? resolveEnsAddress;
    const ensResult = await ensResolver(ensName, {
      targetChainId: parsed.data.chainId,
      signal: ctx.signal,
    });

    if (ensResult.error === 'INVALID_NAME') {
      return { status: 'INVALID_NAME', message: `Invalid ENS name format for "${inputName}".` };
    }
    if (ensResult.error === 'RPC_ERROR') {
      return { status: 'RPC_ERROR', message: `Failed to resolve ENS name "${inputName}" due to an RPC error.` };
    }
    if (!ensResult.address) {
      return { status: 'NOT_FOUND', message: `No address record found for ENS name "${inputName}".` };
    }

    throwIfAborted(ctx.signal);
    if (runtime.isBlocked?.(identity.userId, ensResult.address)) {
      return { status: 'BLOCKED', message: 'This destination is blocked in your Phonebook. No address was queued.' };
    }
    const placeholder = runtime.getVault().addPhonebookAddress(
      { userId: identity.userId, sessionId: identity.sessionId, source: 'USER' }, identity.walletAddress, ensResult.address,
    );
    const fallbackNotice = !ensResult.isChainSpecific && parsed.data.chainId && parsed.data.chainId !== 1
      ? ` (using Ethereum L1 address as fallback for chain ${parsed.data.chainId})`
      : '';
    return {
      status: 'SUCCESS',
      placeholder,
      message: `This is the resolved public address for ${inputName}${fallbackNotice}. Use ${placeholder} instead of ${inputName}.`,
    };
  }

  if (!CONTACT_REFERENCE.test(inputName)) {
    return { status: 'NEEDS_INPUT', message: ASK_FOR_DESTINATION };
  }
  const row = runtime.getVault().findMappingsByName(
    { userId: identity.userId, sessionId: identity.sessionId, source: 'USER' }, [inputName],
  )[0];
  if (!row || row.tag !== 'contact_name') return { status: 'NOT_FOUND', message: NOT_FOUND_PHONEBOOK };
  const name = row.placeholder_value;
  const contact = runtime.getContact(identity.userId, name);
  if (!contact) return { status: 'NOT_FOUND', message: NOT_FOUND_PHONEBOOK };
  throwIfAborted(ctx.signal);
  if (runtime.isBlocked?.(identity.userId, contact.address)) {
    return { status: 'BLOCKED', message: 'This destination is blocked in your Phonebook. No address was queued.' };
  }
  const placeholder = runtime.getVault().addPhonebookAddress(
    { userId: identity.userId, sessionId: identity.sessionId, source: 'USER' }, identity.walletAddress, contact.address,
  );
  //log of resolve tool
  return {
    status: 'SUCCESS',
    placeholder,
    message: `This is the resolved public address for ${inputName}. Use ${placeholder} instead of ${inputName}.`,
  };
}

export const productionContactLookup = getContact;
