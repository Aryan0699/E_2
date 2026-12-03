export type Page = "Chat" | "Activity" | "Settings" | "Phonebook";
export type SettingsTab = "general" | "developer" | "permissions" | "autopay";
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
export type MessageContent =
  | { kind: "text"; text: string }
  | { kind: "clarification"; text: string; options: string[] }
  | { kind: "tool"; name: string; status: string }
  | { kind: "warning"; text: string }
  /** The request did not finish (not a security event). */
  | { kind: "error"; text: string }
  | { kind: "result"; success: boolean; text: string; hash?: string };
export interface ChatAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly localFile?: File;
}
export interface Message {
  id: string;
  role: "user" | "assistant";
  content: MessageContent[];
  timestamp: string;
  turnId?: string;
  traceAvailable?: boolean;
  attachments?: readonly ChatAttachment[];
  /**
   * A smart contract was generated in this turn. Its test and security report is rendered under the reply from
   * GET /contracts/<id>, so the figures come from the tools themselves and not from the assistant's wording.
   */
  contractArtifactId?: string;
}
export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  /** Set by the live backend, whose list does not include the messages (loaded when the chat is opened). */
  messageCount?: number;
  /** Last activity, in ms; the sidebar groups chats by it (Today, Yesterday, ...). */
  updatedAt?: number;
}
export interface ApiRequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}
