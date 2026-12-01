import assert from "node:assert/strict";
import { describe, it, vi, beforeEach, afterEach } from "vitest";
import {
  parseCurrentRoute,
  navigateToChat,
  navigateToPage,
  navigateToTicket,
  closeTicketToChat,
} from "../router";

function createMockWindow(initialUrl = "http://localhost:5173/") {
  let currentUrl = new URL(initialUrl);
  const listeners: Record<string, ((e: Event) => void)[]> = {};

  const location = {
    get origin() {
      return currentUrl.origin;
    },
    get pathname() {
      return currentUrl.pathname;
    },
    set pathname(p: string) {
      currentUrl.pathname = p;
    },
    get search() {
      return currentUrl.search;
    },
    set search(s: string) {
      currentUrl.search = s;
    },
    get href() {
      return currentUrl.href;
    },
  };

  const history = {
    pushState: vi.fn((_state: unknown, _title: string, url: string) => {
      currentUrl = new URL(url, currentUrl.origin);
    }),
    replaceState: vi.fn((_state: unknown, _title: string, url: string) => {
      currentUrl = new URL(url, currentUrl.origin);
    }),
  };

  return {
    location,
    history,
    addEventListener: (type: string, fn: (e: Event) => void) => {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    removeEventListener: (type: string, fn: (e: Event) => void) => {
      listeners[type] = (listeners[type] || []).filter((l) => l !== fn);
    },
    dispatchEvent: (event: Event) => {
      (listeners[event.type] || []).forEach((fn) => fn(event));
      return true;
    },
  };
}

describe("router", () => {
  beforeEach(() => {
    vi.stubGlobal("window", createMockWindow());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("parseCurrentRoute", () => {
    it("defaults to chat view when query is empty", () => {
      const route = parseCurrentRoute("");
      assert.deepEqual(route, { view: "chat", chatId: undefined });
    });

    it("parses ?chat=<id>", () => {
      const route = parseCurrentRoute("?chat=48b111a4-1234-5678");
      assert.deepEqual(route, { view: "chat", chatId: "48b111a4-1234-5678" });
    });

    it("parses ?page=activity, ?page=settings, and ?page=phonebook", () => {
      assert.deepEqual(parseCurrentRoute("?page=activity"), { view: "page", page: "Activity" });
      assert.deepEqual(parseCurrentRoute("?page=settings"), { view: "page", page: "Settings", tab: "general" });
      assert.deepEqual(parseCurrentRoute("?page=settings&tab=developer"), { view: "page", page: "Settings", tab: "developer" });
      assert.deepEqual(parseCurrentRoute("?page=settings&tab=bogus"), { view: "page", page: "Settings", tab: "general" });
      // Permissions now lives in Settings; old links still land there.
      assert.deepEqual(parseCurrentRoute("?page=Permissions"), { view: "page", page: "Settings", tab: "permissions" });
      assert.deepEqual(parseCurrentRoute("?page=phonebook"), { view: "page", page: "Phonebook" });
    });

    it("parses ?ticket=<id> with optional fromChat", () => {
      assert.deepEqual(parseCurrentRoute("?ticket=ticket-99"), {
        view: "ticket",
        ticketId: "ticket-99",
        fromChatId: undefined,
      });

      assert.deepEqual(parseCurrentRoute("?ticket=ticket-99&fromChat=chat-42"), {
        view: "ticket",
        ticketId: "ticket-99",
        fromChatId: "chat-42",
      });
    });

    it("prioritizes ticket view over page or chat", () => {
      const route = parseCurrentRoute("?ticket=t-1&page=activity&chat=c-1");
      assert.equal(route.view, "ticket");
      if (route.view === "ticket") {
        assert.equal(route.ticketId, "t-1");
      }
    });
  });

  describe("navigation helpers", () => {
    it("updates window.location and dispatches popstate event for navigateToChat", () => {
      let popstateFired = false;
      const listener = () => {
        popstateFired = true;
      };
      window.addEventListener("popstate", listener);

      navigateToChat("test-chat-uuid");
      assert.equal(popstateFired, true);
      assert.match(window.location.search, /chat=test-chat-uuid/);

      window.removeEventListener("popstate", listener);
    });

    it("navigates to page and clears chat params", () => {
      navigateToPage("Settings", false, "permissions");
      assert.match(window.location.search, /page=settings/);
      assert.match(window.location.search, /tab=permissions/);
      assert.doesNotMatch(window.location.search, /chat=/);
    });

    it("navigates to ticket with originating fromChat param", () => {
      navigateToTicket("ticket-xyz", "chat-source");
      assert.match(window.location.search, /ticket=ticket-xyz/);
      assert.match(window.location.search, /fromChat=chat-source/);
    });

    it("closes ticket and returns to originating chat", () => {
      closeTicketToChat("chat-source");
      assert.match(window.location.search, /chat=chat-source/);
      assert.doesNotMatch(window.location.search, /ticket=/);
    });
  });
});
