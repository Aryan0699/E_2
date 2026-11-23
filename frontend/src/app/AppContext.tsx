import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import type { Page } from "../types";

function useAppState() {
  const [page, setPage] = useState<Page>("Chat");
  /** Set by the phonebook's "send" action; the chat prefills its input with it. */
  const [recipient, setRecipient] = useState("");
  const [notice, setNotice] = useState("");
  const notify = (text: string) => {
    setNotice(text);
  };
  return { page, setPage, recipient, setRecipient, notice, setNotice, notify };
}

type AppState = ReturnType<typeof useAppState>;
const Context = createContext<AppState | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const state = useAppState();
  return <Context.Provider value={state}>{children}</Context.Provider>;
}

export function useApp() {
  const c = useContext(Context);
  if (!c) throw new Error("Missing AppProvider");
  return c;
}
