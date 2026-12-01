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

/**
 * Blocked addresses apply to the whole account, not to one wallet: a contract blocked while using one wallet
 * is blocked for every wallet the user signs in with. New blocks are stored with wallet_id '*'; rows saved per
 * wallet before this change still count, for every wallet. `walletId` is kept in the signatures for callers
 * but no longer narrows anything.
 */
const ALL_WALLETS = '*';

/** List the user's blocked addresses (account-wide), one entry per address. */
export function listBlockedContacts(userId: string, _walletId?: string): BlockedContactEntry[] {
  return query<BlockedRow>(
    `SELECT user_id, '*' AS wallet_id, blocked_address, MAX(name) AS name
     FROM phonebook_blocked
     WHERE user_id = ?
     GROUP BY blocked_address
     ORDER BY name, blocked_address`,
    [userId],
  ).map(toBlockedEntry);
}

/** Block an address for the whole account (adds it, or updates its name). */
export function blockContact(
  userId: string,
  _walletId: string,
  input: BlockContactInput,
): BlockedContactEntry {
  const normAddress = input.blockedAddress.toLowerCase();
  const name = (input.name ?? '').trim();

  execute(
    `INSERT INTO phonebook_blocked (user_id, wallet_id, blocked_address, name)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, wallet_id, blocked_address) DO UPDATE SET
       name = excluded.name`,
    [userId, ALL_WALLETS, normAddress, name],
  );

  return {
    userId,
    walletId: ALL_WALLETS,
    blockedAddress: normAddress,
    name,
  };
}

/** Unblock an address for the whole account, including any older per-wallet rows for it. */
export function unblockContact(userId: string, _walletId: string, blockedAddress: string): boolean {
  return (
    execute(
      'DELETE FROM phonebook_blocked WHERE user_id = ? AND blocked_address = ?',
      [userId, blockedAddress.toLowerCase()],
    ).changes > 0
  );
}

/** Whether the address is blocked for this user, whichever wallet is in use. */
export function isContactBlocked(userId: string, _walletId: string, blockedAddress: string): boolean {
  const row = queryOne<{ count: number }>(
    `SELECT count(*) as count FROM phonebook_blocked
     WHERE user_id = ? AND blocked_address = ?`,
    [userId, blockedAddress.toLowerCase()],
  );
  return (row?.count ?? 0) > 0;
}

