import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { Page, SettingsTab } from "../types";
import { type AppRoute, parseCurrentRoute, navigateToPage } from "./router";

function useAppState() {
  const [route, setRoute] = useState<AppRoute>(() => parseCurrentRoute());
  const page: Page = route.view === "page" ? route.page : "Chat";

  useEffect(() => {
    const onPop = () => setRoute(parseCurrentRoute());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const setPage = (next: Page, tab?: SettingsTab) => {
    navigateToPage(next, false, tab);
  };

  /** Set by the phonebook's "send" action; the chat prefills its input with it. */
  const [recipient, setRecipient] = useState("");
  const [notice, setNotice] = useState("");
  const notify = (text: string) => {
    setNotice(text);
  };
  return { route, page, setPage, recipient, setRecipient, notice, setNotice, notify };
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
