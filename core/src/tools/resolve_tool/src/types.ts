export const Source = {
  USER: "USER",
  EXTERNAL: "EXTERNAL",
} as const;

export type Source = (typeof Source)[keyof typeof Source];

export const Category = {
  ETHEREUM_NAME: "ethereum_name",
  CONTACT_NAME: "contact_name",
  PHONE_NUMBER: "phone_number",
  EMAIL_ID: "email_id",
  PUBLIC_ADDRESS: "public_address",
  TRANSACTION_HASH: "transaction_hash",
  NUMBER: "number",
} as const;

export type Category = (typeof Category)[keyof typeof Category];

export const PLACEHOLDER_PREFIX: Readonly<Record<Category, string>> = {
  [Category.ETHEREUM_NAME]: "Eth_name",
  [Category.CONTACT_NAME]: "Contact_name",
  [Category.PHONE_NUMBER]: "Phone_number",
  [Category.EMAIL_ID]: "Email_id",
  [Category.PUBLIC_ADDRESS]: "Public_address",
  [Category.TRANSACTION_HASH]: "Transaction_hash",
  [Category.NUMBER]: "Number",
};

export interface ResolveContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
}

export interface ResolveArguments {
  readonly prompt: string;
  readonly otherInfo: Record<string, unknown> | null;
}

export interface PlaceholderRecord {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
  readonly placeholderName: string;
  readonly placeholderValue: string;
  readonly category: Category;
  readonly createdAt: Date;
}

export interface ResolutionCandidate {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
  readonly sourcePlaceholder: string;
  readonly sourceCategory: Category;
  readonly resolvedValue: string;
  readonly resolver: string;
}

export interface StoredResolution {
  readonly candidate: ResolutionCandidate;
  readonly resolvedPlaceholder: string;
  readonly resolvedIndex: number;
  readonly resolvedAt: Date;
}

export type ResolveStatus =
  | "SUCCESS"
  | "PARTIAL"
  | "UNRESOLVED"
  | "NO_MATCH"
  | "ERROR";

export interface ResolutionMetadata {
  readonly placeholder: string;
  readonly resolvedPlaceholder: string;
  readonly tag: Category;
  readonly resolver: string;
}

export interface UnresolvedMetadata {
  readonly placeholder: string;
  readonly reason: string;
  readonly tag?: Category;
}

export interface ResolveResponse {
  readonly requestId: string;
  readonly status: ResolveStatus;
  readonly resolvedPrompt: string | null;
  readonly resolutions: readonly ResolutionMetadata[];
  readonly unresolved: readonly UnresolvedMetadata[];
  readonly warnings: readonly string[];
  readonly errorCode: string | null;
}
