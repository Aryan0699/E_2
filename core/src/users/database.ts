import type { AccountType, Actor, Session, SessionStore, UserRecord, UserStore } from '../auth.js';
import { execute, query, queryOne } from '../db/index.js';
import type { Address } from '../reference-resolver.js';

/**
 * Accounts and their wallets, backed by the users and user_wallets tables
 * (migration v13) in the encrypted app database. user_id is a random UUID made
 * at sign-up; it is the userId every part of the app sees. password_hash is
 * scrypt (see auth.ts), never the password. A user can have many wallets; a
 * wallet belongs to exactly one user.
 */

interface UserRow {
  user_id: string;
  username: string;
  password_hash: string;
}

const toUser = (row: UserRow | undefined): UserRecord | undefined =>
  row && { userId: row.user_id, username: row.username, passwordHash: row.password_hash };

const COLUMNS = 'user_id, username, password_hash';

export class DbUserStore implements UserStore {
  create(user: UserRecord): boolean {
    return (
      execute('INSERT OR IGNORE INTO users (user_id, username, password_hash, created_at) VALUES (?, ?, ?, ?)', [
        user.userId,
        user.username,
        user.passwordHash,
        Date.now(),
      ]).changes === 1
    );
  }

  findByUsername(username: string): UserRecord | undefined {
    return toUser(queryOne<UserRow>(`SELECT ${COLUMNS} FROM users WHERE username = ?`, [username]));
  }

  findById(userId: string): UserRecord | undefined {
    return toUser(queryOne<UserRow>(`SELECT ${COLUMNS} FROM users WHERE user_id = ?`, [userId]));
  }

  listWallets(userId: string): Address[] {
    return query<{ address: string }>('SELECT address FROM user_wallets WHERE user_id = ? ORDER BY created_at, address', [
      userId,
    ]).map((row) => row.address as Address);
  }

  linkWallet(userId: string, address: Address): boolean {
    // address is the primary key, so a wallet can never join a second account.
    execute('INSERT OR IGNORE INTO user_wallets (address, user_id, created_at) VALUES (?, ?, ?)', [address, userId, Date.now()]);
    return queryOne<{ user_id: string }>('SELECT user_id FROM user_wallets WHERE address = ?', [address])?.user_id === userId;
  }

  updatePasswordHash(userId: string, passwordHash: string): boolean {
    return execute('UPDATE users SET password_hash = ? WHERE user_id = ?', [passwordHash, userId]).changes === 1;
  }
}

interface SessionRow {
  session_id: string;
  user_id: string;
  address: string;
  account_type: AccountType;
  chain_id: number;
  actor: Actor;
  expires_at: number;
}

export class DbSessionStore implements SessionStore {
  save(token: string, session: Session): void {
    execute(
      `INSERT OR REPLACE INTO auth_sessions
       (token, session_id, user_id, address, account_type, chain_id, actor, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        token,
        session.authSessionId,
        session.userId,
        session.address,
        session.accountType,
        session.chainId,
        session.actor,
        session.expiresAt,
        Date.now(),
      ],
    );
  }

  get(token: string): Session | undefined {
    const row = queryOne<SessionRow>(
      `SELECT session_id, user_id, address, account_type, chain_id, actor, expires_at
       FROM auth_sessions WHERE token = ?`,
      [token],
    );
    if (!row) return undefined;
    return {
      authSessionId: row.session_id,
      userId: row.user_id,
      address: row.address as Address,
      accountType: row.account_type,
      chainId: row.chain_id,
      actor: row.actor,
      expiresAt: row.expires_at,
    };
  }

  delete(token: string): void {
    execute('DELETE FROM auth_sessions WHERE token = ?', [token]);
  }

  deleteBySessionId(authSessionId: string): void {
    execute('DELETE FROM auth_sessions WHERE session_id = ?', [authSessionId]);
  }

  deleteByUserId(userId: string): string[] {
    const rows = query<{ session_id: string }>('SELECT DISTINCT session_id FROM auth_sessions WHERE user_id = ?', [userId]);
    execute('DELETE FROM auth_sessions WHERE user_id = ?', [userId]);
    return rows.map((row) => row.session_id);
  }

  sweep(now: number, graceMs: number): void {
    execute('DELETE FROM auth_sessions WHERE expires_at + ? <= ?', [graceMs, now]);
  }
}
