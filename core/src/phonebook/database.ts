import { execute, query, queryOne } from '../db/index.js';

/**
 * Per-user phonebook: maps a contact name to an address.
 * Backed by the phonebook_contacts table (migration v12) in the encrypted app
 * database (SQLCipher). Every function is scoped to one user.
 */

export interface PhonebookContact {
  readonly name: string;
  readonly address: string;
  /** Unix milliseconds. */
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ContactInput {
  readonly name: string;
  readonly address: string;
}

interface Row {
  name: string;
  address: string;
  created_at: number;
  updated_at: number;
}

const toContact = (row: Row): PhonebookContact => ({
  name: row.name,
  address: row.address,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function listContacts(userId: string): PhonebookContact[] {
  return query<Row>(
    'SELECT name, address, created_at, updated_at FROM phonebook_contacts WHERE user_id = ? ORDER BY name',
    [userId],
  ).map(toContact);
}

export function getContact(userId: string, name: string): PhonebookContact | undefined {
  const row = queryOne<Row>(
    'SELECT name, address, created_at, updated_at FROM phonebook_contacts WHERE user_id = ? AND name = ?',
    [userId, name],
  );
  return row && toContact(row);
}

/** Returns false if the user already has a contact with this name. */
export function addContact(userId: string, input: ContactInput, now = Date.now()): boolean {
  const result = execute(
    `INSERT INTO phonebook_contacts (user_id, name, address, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, name) DO NOTHING`,
    [userId, input.name, input.address, now, now],
  );
  return result.changes === 1;
}

/** Replaces the address of an existing contact. Returns false if it doesn't exist. */
export function updateContact(userId: string, input: ContactInput, now = Date.now()): boolean {
  const result = execute(
    'UPDATE phonebook_contacts SET address = ?, updated_at = ? WHERE user_id = ? AND name = ?',
    [input.address, now, userId, input.name],
  );
  return result.changes === 1;
}

/** Returns false if the contact doesn't exist. */
export function deleteContact(userId: string, name: string): boolean {
  return execute('DELETE FROM phonebook_contacts WHERE user_id = ? AND name = ?', [userId, name]).changes === 1;
}
