import { request } from "./apiClient";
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

export const phonebookService = http;
