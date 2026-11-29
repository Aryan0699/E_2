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
  if (row) return toContact(row);
  // A spoken or typed contact name may differ only in case. Do not guess if
  // multiple saved names share the same case-insensitive spelling.
  const matches = query<Row>(
    'SELECT name, address, created_at, updated_at FROM phonebook_contacts WHERE user_id = ? AND name = ? COLLATE NOCASE LIMIT 2',
    [userId, name],
  );
  return matches.length === 1 ? toContact(matches[0]!) : undefined;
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

export interface BlockedContactEntry {
  readonly userId: string;
  readonly walletId: string;
  readonly blockedAddress: string;
  readonly name: string;
}

export interface BlockContactInput {
  readonly blockedAddress: string;
  readonly name?: string | undefined;
}

interface BlockedRow {
  user_id: string;
  wallet_id: string;
  blocked_address: string;
  name: string;
}

const toBlockedEntry = (row: BlockedRow): BlockedContactEntry => ({
  userId: row.user_id,
  walletId: row.wallet_id,
  blockedAddress: row.blocked_address,
  name: row.name,
});

/** List all blocked contacts for a user and wallet (including global '*' blocks) */
export function listBlockedContacts(userId: string, walletId: string): BlockedContactEntry[] {
  return query<BlockedRow>(
    `SELECT user_id, wallet_id, blocked_address, name 
     FROM phonebook_blocked 
     WHERE user_id = ? AND wallet_id IN (?, '*')
     ORDER BY name, blocked_address`,
    [userId, walletId.toLowerCase()],
  ).map(toBlockedEntry);
}

/** Add or update a blocked contact entry */
export function blockContact(
  userId: string,
  walletId: string,
  input: BlockContactInput,
): BlockedContactEntry {
  const normAddress = input.blockedAddress.toLowerCase();
  const normWallet = walletId.toLowerCase();
  const name = (input.name ?? '').trim();

  execute(
    `INSERT INTO phonebook_blocked (user_id, wallet_id, blocked_address, name)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, wallet_id, blocked_address) DO UPDATE SET
       name = excluded.name`,
    [userId, normWallet, normAddress, name],
  );

  return {
    userId,
    walletId: normWallet,
    blockedAddress: normAddress,
    name,
  };
}

/** Unblock a contact for this wallet */
export function unblockContact(userId: string, walletId: string, blockedAddress: string): boolean {
  return (
    execute(
      'DELETE FROM phonebook_blocked WHERE user_id = ? AND wallet_id = ? AND blocked_address = ?',
      [userId, walletId.toLowerCase(), blockedAddress.toLowerCase()],
    ).changes > 0
  );
}

/** Check if an address is blocked for this user and wallet */
export function isContactBlocked(userId: string, walletId: string, blockedAddress: string): boolean {
  const row = queryOne<{ count: number }>(
    `SELECT count(*) as count FROM phonebook_blocked 
     WHERE user_id = ? AND wallet_id IN (?, '*') AND blocked_address = ?`,
    [userId, walletId.toLowerCase(), blockedAddress.toLowerCase()],
  );
  return (row?.count ?? 0) > 0;
}

