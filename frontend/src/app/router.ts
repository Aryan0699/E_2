import type { Page, SettingsTab } from "../types";

const SETTINGS_TABS: readonly SettingsTab[] = ["general", "developer", "permissions", "autopay"];

export type AppRoute =
  | { view: "ticket"; ticketId: string; fromChatId?: string }
  | { view: "page"; page: "Activity" | "Phonebook" }
  | { view: "page"; page: "Settings"; tab: SettingsTab }
  | { view: "chat"; chatId?: string };

/** Parse the route from URL search query (or location.search). */
export function parseCurrentRoute(search: string = typeof window !== "undefined" ? window.location.search : ""): AppRoute {
  const params = new URLSearchParams(search);
  const ticketId = params.get("ticket")?.trim();
  if (ticketId) {
    const fromChatId = params.get("fromChat")?.trim() || undefined;
    return { view: "ticket", ticketId, fromChatId };
  }
  const pageParam = params.get("page")?.trim().toLowerCase();
  if (pageParam === "activity") return { view: "page", page: "Activity" };
  // Permissions moved into Settings; old ?page=permissions links open that tab.
  if (pageParam === "permissions") return { view: "page", page: "Settings", tab: "permissions" };
  if (pageParam === "settings") {
    const tab = params.get("tab")?.trim().toLowerCase() as SettingsTab | undefined;
    return { view: "page", page: "Settings", tab: tab && SETTINGS_TABS.includes(tab) ? tab : "general" };
  }
  if (pageParam === "phonebook") return { view: "page", page: "Phonebook" };

  const chatId = params.get("chat")?.trim() || undefined;
  return { view: "chat", chatId };
}

/** Navigates to a specific chat, updating the URL to `?chat=<chatId>`. */
export function navigateToChat(chatId?: string, replace = false): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("ticket");
  url.searchParams.delete("fromChat");
  url.searchParams.delete("page");
  url.searchParams.delete("tab");
  if (chatId) {
    url.searchParams.set("chat", chatId);
  } else {
    url.searchParams.delete("chat");
  }
  const search = url.searchParams.toString();
  const target = url.pathname + (search ? `?${search}` : "");
  if (replace) {
    window.history.replaceState({ view: "chat", chatId }, "", target);
  } else {
    window.history.pushState({ view: "chat", chatId }, "", target);
  }
  window.dispatchEvent(new Event("popstate"));
}

/** Navigates to a non-chat page (Activity, Settings, Phonebook) or Chat. `tab` picks the Settings tab. */
export function navigateToPage(page: Page, replace = false, tab?: SettingsTab): void {
  if (typeof window === "undefined") return;
  if (page === "Chat") {
    const current = parseCurrentRoute();
    navigateToChat(current.view === "chat" ? current.chatId : undefined, replace);
    return;
  }
  const url = new URL(window.location.href);
  url.searchParams.delete("ticket");
  url.searchParams.delete("fromChat");
  url.searchParams.delete("chat");
  url.searchParams.set("page", page.toLowerCase());
  if (page === "Settings" && tab && tab !== "general") url.searchParams.set("tab", tab);
  else url.searchParams.delete("tab");
  const target = url.pathname + `?${url.searchParams.toString()}`;
  if (replace) {
    window.history.replaceState({ view: "page", page, tab }, "", target);
  } else {
    window.history.pushState({ view: "page", page, tab }, "", target);
  }
  window.dispatchEvent(new Event("popstate"));
}

/** Navigates to an execution ticket view. */
export function navigateToTicket(ticketId: string, fromChatId?: string, replace = false): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("page");
  url.searchParams.delete("tab");
  url.searchParams.delete("chat");
  url.searchParams.set("ticket", ticketId);
  if (fromChatId) {
    url.searchParams.set("fromChat", fromChatId);
  } else {
    url.searchParams.delete("fromChat");
  }
  const target = url.pathname + `?${url.searchParams.toString()}`;
  if (replace) {
    window.history.replaceState({ view: "ticket", ticketId, fromChatId }, "", target);
  } else {
    window.history.pushState({ view: "ticket", ticketId, fromChatId }, "", target);
  }
  window.dispatchEvent(new Event("popstate"));
}

/** Closes the ticket screen and returns to the originating chat. */
export function closeTicketToChat(fromChatId?: string): void {
  navigateToChat(fromChatId, false);
}
