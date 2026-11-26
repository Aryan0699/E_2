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
  [Category.ETHEREUM_NAME]: "Placeholder_Eth_name",
  [Category.CONTACT_NAME]: "Placeholder_Contact_name",
  [Category.PHONE_NUMBER]: "Placeholder_Phone_number",
  [Category.EMAIL_ID]: "Placeholder_Email_id",
  [Category.PUBLIC_ADDRESS]: "Placeholder_Public_address",
  [Category.TRANSACTION_HASH]: "Placeholder_Transaction_hash",
  [Category.NUMBER]: "Placeholder_Number",
};

export interface ResolveContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly source: Source;
}

export interface ResolveArguments {
  readonly placeholder: string;
  readonly tag: Category;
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
  | "UNRESOLVED"
  | "ERROR";

export interface ResolveResponse {
  readonly requestId: string;
  readonly status: ResolveStatus;
  readonly placeholder: string | null;
  readonly tag: Category | null;
  readonly resolvedPlaceholder: string | null;
  readonly resolver: string | null;
  readonly unresolvedReason: string | null;
  readonly warnings: readonly string[];
  readonly errorCode: string | null;
}
