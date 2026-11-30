export type Page = "Chat" | "Activity" | "Permissions" | "Phonebook";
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
  | { kind: "result"; success: boolean; text: string; hash?: string }
  /** A reviewed dry-run simulation, rendered inline in the chat (read-only preview). */
  | { kind: "simulation"; simulationId: string };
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
export interface ApiRequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}
