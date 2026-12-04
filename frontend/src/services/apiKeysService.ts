import { request } from "./apiClient";

export type ApiKeyKind = "model" | "etherscan" | "coingecko" | "pinecone";
export type ModelApi = "responses" | "chat_completions";

export interface ModelProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly defaultBaseUrl: string | null;
  readonly defaultApi: ModelApi;
  readonly supportedApis: readonly ModelApi[];
}

/** What the server shows back: never the key itself, only its last 4 characters. */
export interface ApiKeyStatus {
  readonly kind: ApiKeyKind;
  readonly configured: boolean;
  readonly hint?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly api?: ModelApi;
  readonly updatedAt?: number;
}

export interface ApiKeysOverview {
  readonly keys: readonly ApiKeyStatus[];
  /** Daily token allowance on the server's model key; null = unlimited. */
  readonly freeTier: { readonly dailyTokens: number | null; readonly usedToday: number };
  readonly providers: readonly ModelProviderInfo[];
}

export const apiKeysService = {
  get: (): Promise<ApiKeysOverview> => request<ApiKeysOverview>("/settings/api-keys"),
  /** Checked with the provider before it is saved. Needs the account password unlock (POLICY_PASSWORD_REQUIRED). */
  set: (kind: ApiKeyKind, body: { key: string; baseUrl?: string; model?: string; provider?: string; api?: ModelApi }): Promise<ApiKeyStatus> =>
    request<ApiKeyStatus>(`/settings/api-keys/${kind}`, "PUT", body),
  remove: (kind: ApiKeyKind): Promise<void> => request<void>(`/settings/api-keys/${kind}`, "DELETE"),
  /** The custom-contract retrieval index, built in the user's own Pinecone account. */
  pineconeIndex: (): Promise<PineconeIndexStatus> => request<PineconeIndexStatus>("/settings/api-keys/pinecone/index"),
  rebuildPineconeIndex: (): Promise<{ status: string }> => request<{ status: string }>("/settings/api-keys/pinecone/index", "POST"),
};

export interface PineconeIndexStatus {
  /** False when the contract service is not running. */
  readonly available: boolean;
  readonly configured?: boolean;
  readonly corpus?: "ready" | "missing";
  readonly index?: "missing" | "building" | "ready" | "failed";
  readonly owner_matches?: boolean;
}
