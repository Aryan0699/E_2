import { Category, type ResolveContext } from "./types.js";

export interface ResolutionValue {
  readonly value: string;
  readonly resolver: string;
}

export interface ProviderInput {
  readonly category: Category;
  readonly value: string;
  readonly userId: string;
  readonly otherInfo: Record<string, unknown> | null;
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

export class EnsProvider implements ResolutionProvider {
  readonly #lookup: AddressLookup;

  constructor(lookup: AddressLookup) {
    this.#lookup = lookup;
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
  otherInfo: Record<string, unknown> | null,
): ProviderInput {
  return { category, value, userId: context.userId, otherInfo };
}
