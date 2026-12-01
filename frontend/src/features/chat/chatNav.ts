import { useSyncExternalStore } from "react";
import type { Conversation } from "../../types";

/** The signed-in wallet as the sidebar and Settings show it. */
export interface WalletInfo {
  readonly address: string;
  readonly chainName?: string;
  readonly connectorName?: string;
  readonly connectorUid?: string;
  readonly providers: readonly { uid: string; name: string; status: string; active: boolean }[];
  readonly switchProvider: (uid: string) => void;
  readonly chainId?: number;
  readonly networks: readonly { id: number; name: string }[];
  readonly switchNetwork: (chainId: number) => void;
  readonly signOut: () => void;
}

/**
 * What the chat session shares with the rest of the app shell. The session lives inside
 * LiveChat (only once the user is signed in), but the sidebar lists its chats and Settings
 * changes its advanced mode, so the session publishes here and those components read it.
 */
export interface ChatNavState {
  readonly ready: boolean;
  readonly conversations: readonly Conversation[];
  readonly current: string;
  readonly busy: boolean;
  readonly newChatDisabled: boolean;
  readonly runningChatIds: readonly string[];
  readonly advancedMode: boolean;
  readonly supportsAdvancedMode: boolean;
  readonly open: (chatId: string) => void;
  readonly newChat: () => void;
  readonly rename: (chatId: string, title: string) => Promise<void>;
  readonly remove: (chatId: string) => Promise<boolean>;
  readonly setAdvancedMode: (enabled: boolean) => Promise<void>;
  readonly wallet?: WalletInfo;
}

const noop = () => undefined;
const initial: ChatNavState = {
  ready: false,
  conversations: [],
  current: "",
  busy: false,
  newChatDisabled: false,
  runningChatIds: [],
  advancedMode: false,
  supportsAdvancedMode: false,
  open: noop,
  newChat: noop,
  rename: async () => undefined,
  remove: async () => false,
  setAdvancedMode: async () => undefined,
};

let state = initial;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

/** Merges fields into the shared state. */
export function publishChatNav(next: Partial<ChatNavState>) {
  state = { ...state, ...next };
  emit();
}

/** Clears the chat part (on sign-out); the wallet is kept unless cleared separately. */
export function resetChatNav() {
  state = { ...initial, wallet: state.wallet };
  emit();
}

export function useChatNav(): ChatNavState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
