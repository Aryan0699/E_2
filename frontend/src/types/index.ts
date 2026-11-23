export type Page =
  | "Chat"
  | "Activity"
  | "Permissions"
  | "Phonebook"
  | "Privacy"
  | "Settings"
  | "Attack Lab";
export type PermissionValue =
  "deny" | "ask" | "task" | "session" | "persistent";
export interface Permission {
  id: string;
  name: string;
  group: "Information access" | "Actions";
  value: PermissionValue;
  scope: string;
  expiry: string;
  account: string;
}
export interface Contact {
  id: string;
  name: string;
  address: string;
  ens: string;
  network: string;
  note: string;
}
export interface BlockedContact {
  readonly userId?: string;
  readonly walletId?: string;
  readonly blockedAddress: string;
  readonly name?: string;
}
export interface Wallet {
  connected: boolean;
  address: string;
  network: string;
  chainId: number;
  balance: number;
  tokens: { symbol: string; amount: string; usd: number }[];
}
export type TransactionType =
  "eth" | "erc20" | "approval" | "contract" | "swap";
export interface Proposal {
  id: string;
  type: TransactionType;
  action: string;
  amount: number;
  token: string;
  recipient: string;
  address: string;
  network: string;
  chainId: number;
  gas: number;
  status: "pending" | "cancelled" | "reviewed" | "confirmed" | "failed";
  contract?: string;
  functionName?: string;
  args?: Record<string, string>;
  simulation?: string;
  warnings?: string[];
  spender?: string;
  allowance?: string;
  unlimited?: boolean;
}
export type MessageContent =
  | { kind: "text"; text: string }
  | { kind: "proposal"; proposal: Proposal }
  | { kind: "permission"; permission: string; reason: string }
  | { kind: "clarification"; text: string; options: string[] }
  | { kind: "tool"; name: string; status: string }
  | { kind: "warning"; text: string }
  | { kind: "result"; success: boolean; text: string; hash?: string };
export interface Message {
  id: string;
  role: "user" | "assistant";
  content: MessageContent[];
  timestamp: string;
}
export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  /** Set by the live backend, whose list does not include the messages (loaded when the chat is opened). */
  messageCount?: number;
}
export interface ChatRequest {
  conversationId: string;
  message: string;
}
export interface ChatResponse {
  messages: Message[];
}
export interface Activity {
  id: string;
  category: "transaction" | "agent";
  type: string;
  amount?: string;
  recipient?: string;
  network: string;
  hash?: string;
  status: "Pending" | "Confirmed" | "Failed";
  timestamp: string;
  details: string;
}
export interface Settings {
  model: string;
  inference: string;
  history: boolean;
  rpc: string;
  gas: string;
  customGasGwei: number;
  slippage: string;
  customSlippage: number;
  tracking: boolean;
  display: string;
  alerts: boolean;
  deadline: number;
  appearance: string;
  notifications: boolean;
  compact: boolean;
  ttl: number;
}
export interface Restrictions {
  maxTransaction: number;
  dailyLimit: number;
  maxAllowance: number;
  allowedRecipients: string;
  blockedRecipients: string;
  contracts: string;
  functions: string;
  chains: string;
  maxGas: number;
  maxSlippage: number;
  highRisk: string;
  duration: string;
}
export interface PrivacyState {
  counts: Record<string, number>;
  retention: string;
  services: { id: string; name: string; status: string }[];
  activity: string[];
}
export interface SecurityState {
  paused: boolean;
  vault: string;
  keyring: string;
  guardrails: string;
}
export interface SecurityScenario {
  id: string;
  name: string;
  description: string;
  expected: string;
}
export interface SecurityResult {
  result: "PASS" | "FAIL" | "REVIEW" | "ERROR";
  actual: string;
  details: string;
}
export interface ApiRequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}
