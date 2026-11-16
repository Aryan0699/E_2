import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import type { Page, Proposal } from "../types";
import { useResource } from "../hooks/useResource";
import { walletService } from "../services/walletService";
import { settingsService } from "../services/settingsService";
import { permissionsService } from "../services/permissionsService";
import { securityService } from "../services/securityService";
function useAppState() {
  const [page, setPage] = useState<Page>("Chat");
  const [recipient, setRecipient] = useState("");
  const [pending, setPending] = useState<Proposal | null>(null);
  const [notice, setNotice] = useState("");
  const wallet = useResource(walletService.get);
  const security = useResource(securityService.get);
  const restrictions = useResource(permissionsService.restrictions);
  const permissions = useResource(permissionsService.list);
  const settings = useResource(settingsService.get);
  const notify = (text: string) => {
    setNotice(text);
  };
  return {
    page,
    setPage,
    recipient,
    setRecipient,
    pending,
    setPending,
    notice,
    setNotice,
    notify,
    wallet,
    security,
    restrictions,
    permissions,
    settings,
  };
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
