import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { PublicClient } from 'viem';
import { generateSiweNonce, parseSiweMessage, verifySiweMessage } from 'viem/siwe';
import type { Source } from './repositories/vault/index.js';
import type { Address, ResolutionContext } from './reference-resolver.js';

/**
 * Accounts and login, in this order:
 *   1. signUp(username, password)            -> creates the account and its random userId
 *   2. logIn(username, password)             -> returns userId + a short-lived loginToken
 *   3. createNonce() + signIn(loginToken, …) -> SIWE: the wallet proves itself; a wallet the
 *                                               account hasn't used before is linked to it
 * A user can have many wallets; a wallet belongs to one user. After `maxFailedLogins`
 * wrong passwords in a row the username is locked for `lockoutMs`.
 * Then session tokens + the `authenticate` guard that every step calls first.
 * The HTTP server persists sessions in the encrypted app database; tests and
 * standalone callers can use the in-memory default.
 */

export type AuthErrorCode =
  | 'NONCE_INVALID'
  | 'MESSAGE_INVALID'
  | 'CHAIN_NOT_ALLOWED'
  | 'SIGNATURE_INVALID'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'ACTOR_NOT_ALLOWED'
  | 'USERNAME_TAKEN'
  | 'CREDENTIALS_INVALID'
  | 'ACCOUNT_LOCKED'
  | 'POLICY_PASSWORD_REQUIRED'
  | 'WALLET_TAKEN'
  | 'WALLET_NOT_LINKED';

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode) {
    super(code);
    this.name = 'AuthError';
  }
}

/** user = the human with the wallet; agent = the LLM acting for them (can't approve/execute). */
export type Actor = 'user' | 'agent';
export type AccountType = ResolutionContext['account']['type'];

export interface Session {
  readonly authSessionId: string; // created at wallet sign-in; distinct from chatSessionId
  readonly userId: string; // random id made at sign-up (not the wallet address)
  readonly address: Address;
  readonly accountType: AccountType;
  readonly chainId: number;
  readonly actor: Actor;
  readonly expiresAt: number; // ms epoch
}

/** A registered account. Its wallets are kept separately (see UserStore.listWallets). */
export interface UserRecord {
  readonly userId: string;
  readonly username: string;
  readonly passwordHash: string;
}

/** Where accounts live. The server uses the database (users/database.ts); tests use the in-memory default. */
export interface UserStore {
  /** Returns false if the username is taken. */
  create(user: UserRecord): boolean;
  findByUsername(username: string): UserRecord | undefined;
  findById(userId: string): UserRecord | undefined;
  /** The user's linked wallets (lowercase), oldest first. */
  listWallets(userId: string): Address[];
  /** Links a wallet to the user (no-op if already theirs). Returns false if it belongs to another user. */
  linkWallet(userId: string, address: Address): boolean;
  /** Replaces the stored password hash for an existing user. */
  updatePasswordHash(userId: string, passwordHash: string): boolean;
}

/** Where session tokens live. The server uses the database (users/database.ts); tests use the in-memory default. */
export interface SessionStore {
  save(token: string, session: Session): void;
  get(token: string): Session | undefined;
  delete(token: string): void;
  deleteBySessionId(authSessionId: string): void;
  /** Deletes every session for `userId` and returns their unique `authSessionId`s. */
  deleteByUserId(userId: string): string[];
  sweep(now: number, graceMs: number): void;
}

export class InMemorySessionStore implements SessionStore {
  readonly #tokens = new Map<string, Session>();

  save(token: string, session: Session): void {
    this.#tokens.set(token, session);
  }

  get(token: string): Session | undefined {
    return this.#tokens.get(token);
  }

  delete(token: string): void {
    this.#tokens.delete(token);
  }

  deleteBySessionId(authSessionId: string): void {
    for (const [token, session] of this.#tokens) {
      if (session.authSessionId === authSessionId) this.#tokens.delete(token);
    }
  }

  deleteByUserId(userId: string): string[] {
    const sessionIds = new Set<string>();
    for (const [token, session] of this.#tokens) {
      if (session.userId === userId) {
        sessionIds.add(session.authSessionId);
        this.#tokens.delete(token);
      }
    }
    return [...sessionIds];
  }

  sweep(now: number, graceMs: number): void {
    for (const [token, session] of this.#tokens) {
      if (session.expiresAt + graceMs <= now) this.#tokens.delete(token);
    }
  }
}

/** Result of the password step; `loginToken` is required by the wallet step. */
export interface LoginResult {
  readonly userId: string;
  readonly username: string;
  readonly loginToken: string;
  readonly expiresAt: number;
  /** Wallets already linked to the account. Signing with a new one links it. */
  readonly wallets: Address[];
}

export interface AuthOptions {
  readonly domain: string; // must match the SIWE message, e.g. "app.example.com"
  readonly chainIds: readonly number[];
  /** Used to verify smart-account (EIP-1271/6492) signatures; EOAs verify offline. */
  readonly client: PublicClient;
  readonly users?: UserStore;
  readonly sessions?: SessionStore;
  readonly sessionTtlMs?: number;
  readonly agentTtlMs?: number;
  readonly nonceTtlMs?: number;
  /** How long the password step stays valid while the user signs with the wallet. */
  readonly loginTtlMs?: number;
  /** Wrong passwords in a row before the username is locked. Default 3. */
  readonly maxFailedLogins?: number;
  /** How long a locked username stays locked. Default 15 minutes. */
  readonly lockoutMs?: number;
  readonly now?: () => number;
}

/** How often expired nonces and tokens are swept from memory. */
const SWEEP_INTERVAL_MS = 60_000;
/** Keep expired tokens this long so clients get TOKEN_EXPIRED ("log in again"), not TOKEN_INVALID. */
const EXPIRED_TOKEN_GRACE_MS = 60 * 60_000;
const POLICY_UNLOCK_MS = 5 * 60_000;

export class Auth {
  readonly #nonces = new Map<string, number>(); // nonce -> expiresAt
  readonly #logins = new Map<string, { userId: string; expiresAt: number }>(); // loginToken -> password step
  readonly #sessions: SessionStore;
  readonly #failures = new Map<string, { count: number; lockedUntil: number }>(); // username -> wrong passwords
  readonly #policyUnlocks = new Map<string, number>(); // authSessionId -> fixed expiry
  readonly #opts: Required<Omit<AuthOptions, 'sessions'>> & { sessions?: SessionStore };
  #nextSweepAt = 0;

  constructor(options: AuthOptions) {
    this.#sessions = options.sessions ?? new InMemorySessionStore();
    this.#opts = {
      users: new InMemoryUserStore(),
      sessionTtlMs: 15 * 60_000,
      agentTtlMs: 10 * 60_000,
      nonceTtlMs: 5 * 60_000,
      loginTtlMs: 5 * 60_000,
      maxFailedLogins: 3,
      lockoutMs: 15 * 60_000,
      now: Date.now,
      ...options,
    };
  }

  /** Sign-up: creates the account with a new random user id. */
  async signUp(username: string, password: string): Promise<{ userId: string; username: string }> {
    const name = normalizeUsername(username);
    if (this.#opts.users.findByUsername(name)) throw new AuthError('USERNAME_TAKEN');
    const user: UserRecord = { userId: randomUUID(), username: name, passwordHash: await hashPassword(password) };
    if (!this.#opts.users.create(user)) throw new AuthError('USERNAME_TAKEN'); // lost a race
    return { userId: user.userId, username: name };
  }

  /** Login step 1: username + password. Returns the user id and a short-lived token for the wallet step. */
  async logIn(username: string, password: string): Promise<LoginResult> {
    this.#sweep();
    const name = normalizeUsername(username);
    const user = await this.#checkPassword(name, this.#opts.users.findByUsername(name), password);

    const loginToken = token();
    const expiresAt = this.#opts.now() + this.#opts.loginTtlMs;
    this.#logins.set(loginToken, { userId: user.userId, expiresAt });
    return {
      userId: user.userId,
      username: user.username,
      loginToken,
      expiresAt,
      wallets: this.#opts.users.listWallets(user.userId),
    };
  }

  /** Login step 2a: one-time value the wallet must include in what it signs. */
  createNonce(): string {
    this.#sweep();
    const nonce = generateSiweNonce();
    this.#nonces.set(nonce, this.#opts.now() + this.#opts.nonceTtlMs);
    return nonce;
  }

  /**
   * Login step 2b: verify the SIWE message and return the session token.
   * A wallet the account hasn't used before is linked to it, unless another account owns it.
   */
  async signIn(
    loginToken: string,
    message: string,
    signature: `0x${string}`,
    accountType: AccountType,
  ): Promise<string> {
    // Consume the password step: one wallet attempt per password login.
    const login = this.#logins.get(loginToken);
    this.#logins.delete(loginToken);
    if (!login) throw new AuthError('TOKEN_INVALID');
    if (login.expiresAt <= this.#opts.now()) throw new AuthError('TOKEN_EXPIRED');

    const { address, chainId } = await this.#verifySiwe(message, signature);
    const user = this.#opts.users.findById(login.userId);
    if (!user) throw new AuthError('TOKEN_INVALID');
    if (!this.#opts.users.linkWallet(user.userId, address)) throw new AuthError('WALLET_TAKEN');

    return this.#issue({
      authSessionId: token(),
      userId: user.userId,
      address,
      accountType,
      chainId,
      actor: 'user',
      expiresAt: this.#opts.now() + this.#opts.sessionTtlMs,
    });
  }

  /**
   * Reset a forgotten password using a SIWE signature from a wallet already linked to `username`.
   * Clears any active lockout and revokes all existing sessions for that user.
   */
  async resetPasswordWithSiwe(
    username: string,
    newPassword: string,
    message: string,
    signature: `0x${string}`,
  ): Promise<{ userId: string; username: string; revokedSessionIds: string[] }> {
    this.#sweep();
    const name = normalizeUsername(username);
    const { address } = await this.#verifySiwe(message, signature);
    const user = this.#opts.users.findByUsername(name);
    if (!user || !this.#opts.users.listWallets(user.userId).includes(address)) {
      throw new AuthError('WALLET_NOT_LINKED');
    }

    const passwordHash = await hashPassword(newPassword);
    this.#opts.users.updatePasswordHash(user.userId, passwordHash);
    this.#failures.delete(name);
    for (const [value, login] of this.#logins) {
      if (login.userId === user.userId) this.#logins.delete(value);
    }
    const revokedSessionIds = this.#sessions.deleteByUserId(user.userId);
    for (const sessionId of revokedSessionIds) this.#policyUnlocks.delete(sessionId);
    return { userId: user.userId, username: user.username, revokedSessionIds };
  }

  async #verifySiwe(message: string, signature: `0x${string}`): Promise<{ address: Address; chainId: number }> {
    const fields = parseSiweMessage(message);
    if (!fields.address || !fields.nonce || !fields.chainId) throw new AuthError('MESSAGE_INVALID');

    // Consume the nonce before verifying so a signature can never be tried twice.
    const nonceExpiry = this.#nonces.get(fields.nonce);
    this.#nonces.delete(fields.nonce);
    if (nonceExpiry === undefined || nonceExpiry < this.#opts.now()) throw new AuthError('NONCE_INVALID');

    if (!this.#opts.chainIds.includes(fields.chainId)) throw new AuthError('CHAIN_NOT_ALLOWED');

    // Checks domain, nonce, address, expiry and the signature (EOA or smart account).
    const valid = await verifySiweMessage(this.#opts.client, {
      message,
      signature,
      domain: this.#opts.domain,
      nonce: fields.nonce,
      time: new Date(this.#opts.now()),
    }).catch(() => false);
    if (!valid) throw new AuthError('SIGNATURE_INVALID');

    return { address: fields.address.toLowerCase() as Address, chainId: fields.chainId };
  }

  /**
   * Login step 2 (fast path): resume a session for a wallet already linked to this account without
   * requiring another SIWE signature. Consumes `loginToken`.
   */
  resumeSession(
    loginToken: string,
    walletAddress: `0x${string}`,
    chainId: number,
    accountType: AccountType = 'eoa',
  ): string {
    const login = this.#logins.get(loginToken);
    this.#logins.delete(loginToken);
    if (!login) throw new AuthError('TOKEN_INVALID');
    if (login.expiresAt <= this.#opts.now()) throw new AuthError('TOKEN_EXPIRED');
    if (!this.#opts.chainIds.includes(chainId)) throw new AuthError('CHAIN_NOT_ALLOWED');

    const user = this.#opts.users.findById(login.userId);
    if (!user) throw new AuthError('TOKEN_INVALID');

    const address = walletAddress.toLowerCase() as Address;
    if (!this.#opts.users.listWallets(user.userId).includes(address)) {
      throw new AuthError('WALLET_NOT_LINKED');
    }

    return this.#issue({
      authSessionId: token(),
      userId: user.userId,
      address,
      accountType,
      chainId,
      actor: 'user',
      expiresAt: this.#opts.now() + this.#opts.sessionTtlMs,
    });
  }

  /** Step 3: a shorter-lived token for the agent, tied to the same session. */
  issueAgentToken(userToken: string): string {
    const user = this.authenticate(userToken, ['user']);
    return this.#issue({
      ...user,
      actor: 'agent',
      expiresAt: Math.min(user.expiresAt, this.#opts.now() + this.#opts.agentTtlMs),
    });
  }

  /**
   * The guard. Call before every step with the actors allowed there,
   * e.g. prepare: ['user','agent']; approve/execute: ['user'].
   */
  authenticate(token: string, allowed: readonly Actor[]): Session {
    this.#sweep();
    const session = this.#sessions.get(token);
    if (!session) throw new AuthError('TOKEN_INVALID');
    if (session.expiresAt <= this.#opts.now()) {
      this.#sessions.delete(token);
      throw new AuthError('TOKEN_EXPIRED');
    }
    if (!allowed.includes(session.actor)) throw new AuthError('ACTOR_NOT_ALLOWED');
    return session;
  }

  /** The account's username, for display (GET /auth/me). Undefined if the account is gone. */
  username(userId: string): string | undefined {
    return this.#opts.users.findById(userId)?.username;
  }

  /** Recheck the account password before editing either wallet or across-wallet policy. */
  async unlockPolicy(token: string, password: string): Promise<number> {
    const session = this.authenticate(token, ['user']);
    const user = this.#opts.users.findById(session.userId);
    await this.#checkPassword(user?.username ?? session.userId, user, password);
    // Later policy saves do not extend this deadline. A new password check does.
    const expiresAt = Math.min(session.expiresAt, this.#opts.now() + POLICY_UNLOCK_MS);
    this.#policyUnlocks.set(session.authSessionId, expiresAt);
    return expiresAt;
  }

  requirePolicyUnlock(session: Session): void {
    if (session.actor !== 'user' || (this.#policyUnlocks.get(session.authSessionId) ?? 0) <= this.#opts.now()) {
      throw new AuthError('POLICY_PASSWORD_REQUIRED');
    }
  }

  async #checkPassword(name: string, user: UserRecord | undefined, password: string): Promise<UserRecord> {
    const now = this.#opts.now();
    const failures = this.#failures.get(name);
    if (failures && failures.lockedUntil > now) throw new AuthError('ACCOUNT_LOCKED');
    // Use the same lockout counters for login and policy changes.
    const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !ok) {
      const count = (failures?.count ?? 0) + 1;
      const locked = count >= this.#opts.maxFailedLogins;
      this.#failures.set(name, { count: locked ? 0 : count, lockedUntil: locked ? now + this.#opts.lockoutMs : 0 });
      throw new AuthError(locked ? 'ACCOUNT_LOCKED' : 'CREDENTIALS_INVALID');
    }
    this.#failures.delete(name);
    return user;
  }

  /**
   * Middleware: wraps a step so it only runs for a valid token from an allowed
   * actor, and receives the verified session as its first argument.
   */
  withAuth<A extends unknown[], R>(
    allowed: readonly Actor[],
    step: (session: Session, ...args: A) => R,
  ): (token: string, ...args: A) => R {
    return (token, ...args) => step(this.authenticate(token, allowed), ...args);
  }

  /**
   * Logout: kills the user token and every agent token of that session.
   * Requires the user's own token, so nobody can revoke a session they don't hold.
   */
  revoke(userToken: string): void {
    const { authSessionId } = this.authenticate(userToken, ['user']);
    this.#sessions.deleteBySessionId(authSessionId);
    this.#policyUnlocks.delete(authSessionId);
  }

  /**
   * Drop expired nonces, login tokens and session tokens.
   * Runs at most once per SWEEP_INTERVAL_MS on normal calls, so memory stays
   * bounded without a background timer, and tests' injected clock still applies.
   */
  #sweep(): void {
    const now = this.#opts.now();
    if (now < this.#nextSweepAt) return;
    this.#nextSweepAt = now + SWEEP_INTERVAL_MS;
    for (const [authSessionId, expiresAt] of this.#policyUnlocks) if (expiresAt <= now) this.#policyUnlocks.delete(authSessionId);
    for (const [nonce, expiresAt] of this.#nonces) if (expiresAt < now) this.#nonces.delete(nonce);
    for (const [value, login] of this.#logins) if (login.expiresAt < now) this.#logins.delete(value);
    for (const [name, f] of this.#failures) if (f.lockedUntil > 0 && f.lockedUntil < now) this.#failures.delete(name);
    this.#sessions.sweep(now, EXPIRED_TOKEN_GRACE_MS);
  }

  #issue(session: Session): string {
    const value = token();
    this.#sessions.save(value, session);
    return value;
  }
}

/** Bridge to the reference resolver. `source` is the origin of the referenced data. */
export function toResolutionContext(session: Session, source: Source): ResolutionContext {
  return {
    userId: session.userId,
    sessionId: session.authSessionId,
    chainId: session.chainId,
    source,
    account: { type: session.accountType, address: session.address },
  };
}

/** Usernames are case-insensitive. */
const normalizeUsername = (username: string) => username.trim().toLowerCase();

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const KEY_LEN = 64;

/** Stored as "scrypt$<salt b64>$<hash b64>". The plain password is never stored or logged. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LEN);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

/** Compared against when the username doesn't exist, so timing doesn't reveal which usernames exist. */
const DUMMY_HASH = `scrypt$${randomBytes(16).toString('base64')}$${randomBytes(KEY_LEN).toString('base64')}`;

/** Default store for tests and scripts; the server uses DbUserStore. */
export class InMemoryUserStore implements UserStore {
  readonly #byId = new Map<string, UserRecord>();
  readonly #walletOwner = new Map<Address, string>(); // wallet -> userId, in link order

  create(user: UserRecord): boolean {
    if (this.findByUsername(user.username)) return false;
    this.#byId.set(user.userId, user);
    return true;
  }

  findByUsername(username: string): UserRecord | undefined {
    for (const user of this.#byId.values()) if (user.username === username) return user;
    return undefined;
  }

  findById(userId: string): UserRecord | undefined {
    return this.#byId.get(userId);
  }

  listWallets(userId: string): Address[] {
    return [...this.#walletOwner].filter(([, owner]) => owner === userId).map(([address]) => address);
  }

  linkWallet(userId: string, address: Address): boolean {
    const owner = this.#walletOwner.get(address);
    if (owner) return owner === userId;
    this.#walletOwner.set(address, userId);
    return true;
  }

  updatePasswordHash(userId: string, passwordHash: string): boolean {
    const existing = this.#byId.get(userId);
    if (!existing) return false;
    this.#byId.set(userId, { ...existing, passwordHash });
    return true;
  }
}

const token = () => randomBytes(32).toString('base64url');
