import { createPublicClient, http, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";
import { Category, type ResolveContext } from "./types.js";

export interface ResolutionValue {
  readonly value: string;
  readonly resolver: string;
}

export interface ProviderInput {
  readonly category: Category;
  readonly value: string;
  readonly userId: string;
}

export interface ResolutionProvider {
  resolve(input: ProviderInput): Promise<ResolutionValue | null> | ResolutionValue | null;
}

export type AddressLookup = (name: string) => Promise<string | null> | string | null;

export function normalizeEthereumAddress(value: unknown): string | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

type PhonebookRecords = Readonly<Record<string, Readonly<Record<string, string>>>>;

function normalizeRecords(records: PhonebookRecords): Map<string, Map<string, string>> {
  return new Map(
    Object.entries(records).map(([userId, contacts]) => [
      userId,
      new Map(Object.entries(contacts).map(([name, address]) => [name.toLocaleLowerCase(), address])),
    ]),
  );
}

export class PhonebookProvider implements ResolutionProvider {
  readonly #records: Map<string, Map<string, string>>;

  constructor(records: PhonebookRecords) {
    this.#records = normalizeRecords(records);
  }

  resolve(input: ProviderInput): ResolutionValue | null {
    if (input.category !== Category.CONTACT_NAME) return null;
    const address = normalizeEthereumAddress(
      this.#records.get(input.userId)?.get(input.value.toLocaleLowerCase()),
    );
    return address ? { value: address, resolver: "phonebook" } : null;
  }
}

export class WalletNameProvider implements ResolutionProvider {
  readonly #records: Map<string, Map<string, string>>;

  constructor(records: PhonebookRecords) {
    this.#records = normalizeRecords(records);
  }

  resolve(input: ProviderInput): ResolutionValue | null {
    if (
      input.category !== Category.CONTACT_NAME
      && input.category !== Category.ETHEREUM_NAME
    ) return null;
    const address = normalizeEthereumAddress(
      this.#records.get(input.userId)?.get(input.value.toLocaleLowerCase()),
    );
    return address ? { value: address, resolver: "wallet_name" } : null;
  }
}

export interface EnsProviderOptions {
  /** Optional custom address lookup function. If provided, overrides on-chain RPC lookup. */
  readonly lookup?: AddressLookup;
  /** Existing viem PublicClient (must be on Ethereum mainnet for ENS). */
  readonly client?: PublicClient;
  /** Custom RPC URL for Ethereum mainnet (falls back to env ETHEREUM_MAINNET_RPC_URL or viem's default public transport). */
  readonly rpcUrl?: string;
  /** Timeout in ms for network calls (default: 10_000). */
  readonly timeoutMs?: number;
  /** Retry count for network calls (default: 2). */
  readonly retryCount?: number;
}

export function createEnsPublicClient(options: {
  rpcUrl?: string;
  timeoutMs?: number;
  retryCount?: number;
} = {}): PublicClient {
  const rpcUrl =
    options.rpcUrl
    || (typeof process !== "undefined"
      ? process.env?.ETHEREUM_MAINNET_RPC_URL
        || process.env?.MAINNET_RPC_URL
        || process.env?.ETH_RPC_URL
      : undefined);

  return createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, {
      timeout: options.timeoutMs ?? 10_000,
      retryCount: options.retryCount ?? 2,
    }),
  });
}

export class EnsProvider implements ResolutionProvider {
  readonly #lookup: AddressLookup;
  readonly #client?: PublicClient;

  constructor(optionsOrLookup?: EnsProviderOptions | AddressLookup) {
    if (typeof optionsOrLookup === "function") {
      this.#lookup = optionsOrLookup;
    } else if (optionsOrLookup?.lookup) {
      this.#lookup = optionsOrLookup.lookup;
      this.#client = optionsOrLookup.client;
    } else {
      const client = optionsOrLookup?.client ?? createEnsPublicClient({
        rpcUrl: optionsOrLookup?.rpcUrl,
        timeoutMs: optionsOrLookup?.timeoutMs,
        retryCount: optionsOrLookup?.retryCount,
      });
      this.#client = client;
      this.#lookup = async (name: string) => {
        try {
          const normalizedName = normalize(name.trim());
          const address = await client.getEnsAddress({ name: normalizedName });
          return address;
        } catch {
          return null;
        }
      };
    }
  }

  get client(): PublicClient | undefined {
    return this.#client;
  }

  async resolve(input: ProviderInput): Promise<ResolutionValue | null> {
    if (input.category !== Category.ETHEREUM_NAME) return null;
    const address = normalizeEthereumAddress(await this.#lookup(input.value));
    return address ? { value: address, resolver: "ens" } : null;
  }
}

export function providerInput(
  category: Category,
  value: string,
  context: ResolveContext,
): ProviderInput {
  return { category, value, userId: context.userId };
}
