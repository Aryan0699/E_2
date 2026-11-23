import { apiMode, request } from "./apiClient";
import type { BlockedContact, Contact } from "../types";

type ContactInput = Omit<Contact, "id">;

interface CoreContact {
  name: string;
  address: string;
}

const fromCore = (c: CoreContact): Contact => ({
  id: c.name,
  name: c.name,
  address: c.address,
  ens: "",
  network: "Ethereum",
  note: "",
});

const http = {
  list: async (): Promise<Contact[]> =>
    (await request<{ contacts: CoreContact[] }>("/phonebook")).contacts.map(fromCore),

  create: async (c: ContactInput): Promise<Contact> =>
    fromCore(
      (
        await request<{ contact: CoreContact }>("/phonebook/add", "POST", {
          name: c.name.trim(),
          address: c.address.trim(),
        })
      ).contact,
    ),

  update: async (id: string, c: ContactInput): Promise<Contact> => {
    const name = c.name.trim();
    const body = { name, address: c.address.trim() };
    if (name === id) {
      return fromCore((await request<{ contact: CoreContact }>("/phonebook/update", "PUT", body)).contact);
    }
    const added = await request<{ contact: CoreContact }>("/phonebook/add", "POST", body);
    await request<void>("/phonebook/delete", "DELETE", { name: id });
    return fromCore(added.contact);
  },

  remove: (id: string): Promise<void> =>
    request<void>("/phonebook/delete", "DELETE", { name: id }),

  listBlocked: async (): Promise<BlockedContact[]> =>
    (await request<{ blocked: BlockedContact[] }>("/phonebook/blocked")).blocked,

  block: async (blockedAddress: string, name?: string): Promise<BlockedContact> =>
    (
      await request<{ blocked: BlockedContact }>("/phonebook/blocked", "POST", {
        blockedAddress: blockedAddress.trim(),
        name: name?.trim(),
      })
    ).blocked,

  unblock: async (blockedAddress: string): Promise<void> =>
    request<void>("/phonebook/blocked", "DELETE", { blockedAddress: blockedAddress.trim() }),
};

// In-memory store for mock mode
let mockBlocked: BlockedContact[] = [
  {
    blockedAddress: "0x000000000000000000000000000000000000dead",
    name: "Phishing Contract",
  },
];

const mock = {
  list: () => request<Contact[]>("/api/contacts"),
  create: (body: ContactInput) => request<Contact>("/api/contacts", "POST", body),
  update: (id: string, body: ContactInput) =>
    request<Contact>(`/api/contacts/${encodeURIComponent(id)}`, "PATCH", body),
  remove: (id: string) => request<void>(`/api/contacts/${encodeURIComponent(id)}`, "DELETE"),

  listBlocked: async (): Promise<BlockedContact[]> => [...mockBlocked],
  block: async (blockedAddress: string, name?: string): Promise<BlockedContact> => {
    const entry: BlockedContact = { blockedAddress: blockedAddress.toLowerCase(), name: name ?? "" };
    mockBlocked = mockBlocked.filter((b) => b.blockedAddress !== entry.blockedAddress);
    mockBlocked.push(entry);
    return entry;
  },
  unblock: async (blockedAddress: string): Promise<void> => {
    mockBlocked = mockBlocked.filter((b) => b.blockedAddress.toLowerCase() !== blockedAddress.toLowerCase());
  },
};

export const phonebookService = apiMode === "http" ? http : mock;
