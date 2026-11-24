import type { Page } from "../types";

export type AppRoute =
  | { view: "ticket"; ticketId: string; fromChatId?: string }
  | { view: "page"; page: "Activity" | "Permissions" | "Phonebook" }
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
  if (pageParam === "permissions") return { view: "page", page: "Permissions" };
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

/** Navigates to a non-chat page (Activity, Permissions, Phonebook) or Chat. */
export function navigateToPage(page: Page, replace = false): void {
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
  const target = url.pathname + `?${url.searchParams.toString()}`;
  if (replace) {
    window.history.replaceState({ view: "page", page }, "", target);
  } else {
    window.history.pushState({ view: "page", page }, "", target);
  }
  window.dispatchEvent(new Event("popstate"));
}

/** Navigates to an execution ticket view. */
export function navigateToTicket(ticketId: string, fromChatId?: string, replace = false): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("page");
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
