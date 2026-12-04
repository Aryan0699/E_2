import { createSiweMessage } from "viem/siwe";

import { SignInError, type AuthSession } from "../auth/session";

/**
 * The API host's sign-in (core: src/auth.ts). The account step runs first, then the wallet step:
 *
 *   1. POST /auth/signup  { username, password }          (only when creating an account)
 *   2. POST /auth/login   { username, password }          → { userId, loginToken }
 *   3. GET  /auth/nonce → the wallet signs a SIWE message → POST /auth/siwe { loginToken, message, signature }
 *                                                          → { token, expiresAt, address, chainId }
 *
 * The result has the same shape as features/auth's AuthSession and is saved in the same sessionStore, so every
 * screen that reads the session (chat, tickets) uses one sign-in.
 */
export interface AccountSignInOptions {
  /** API host base, e.g. "/api". */
  readonly apiUrl: string;
  readonly username: string;
  readonly password: string;
  /** Create the account first (step 1). */
  readonly createAccount: boolean;
  readonly address: `0x${string}`;
  readonly chainId: number;
  /** Asks the wallet to sign (wagmi signMessageAsync). The user sees the full message. */
  readonly signMessage: (message: string) => Promise<`0x${string}`>;
  readonly origin?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

/** Plain-language messages for the codes the host returns (core: src/http/errors.ts). */
const MESSAGES: Record<string, string> = {
  USERNAME_TAKEN: "That username is taken. Sign in instead, or choose another.",
  CREDENTIALS_INVALID: "Wrong username or password.",
  TOKEN_INVALID: "The sign-in step expired. Try again.",
  ACCOUNT_LOCKED: "Too many wrong passwords. Try again later.",
  WALLET_TAKEN: "This wallet belongs to another account.",
  WALLET_NOT_LINKED: "This wallet is not linked to that account.",
  CHAIN_NOT_ALLOWED: "Switch your wallet to a supported network.",
  SIGNATURE_INVALID: "The wallet signature was not accepted.",
  NONCE_INVALID: "The sign-in request expired. Try again.",
  VALIDATION_FAILED: "Check the username (3–32 letters, digits, _ . -) and password (at least 8 characters).",
};

/** Result of the password step. The login token is valid for a few minutes and is spent by the wallet step. */
export interface AccountLogin {
  readonly loginToken: string;
  readonly username: string;
  readonly expiresAt?: number;
  /** Wallets already linked to this account (lower- or checksum-case addresses). */
  readonly wallets: readonly string[];
}

type Fetch = typeof fetch;

function poster(apiUrl: string, doFetch: Fetch) {
  return async (path: string, body: unknown) => {
    const response = await doFetch(`${apiUrl}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof data["code"] === "string" ? data["code"] : `http_${response.status}`;
      throw new SignInError(code, MESSAGES[code] ?? (typeof data["message"] === "string" ? data["message"] : "Sign-in failed"));
    }
    return data;
  };
}

const fetchOf = (options: { fetch?: Fetch }): Fetch => options.fetch ?? ((input, init) => fetch(input, init));

/** Step 1 (and the optional signup): username + password. No wallet is involved yet. */
export async function logInAccount(
  options: Pick<AccountSignInOptions, "apiUrl" | "username" | "password" | "createAccount" | "fetch">,
): Promise<AccountLogin> {
  const post = poster(options.apiUrl, fetchOf(options));
  const credentials = { username: options.username.trim(), password: options.password };
  if (options.createAccount) await post("/auth/signup", credentials);
  const login = await post("/auth/login", credentials);
  const loginToken = login["loginToken"];
  if (typeof loginToken !== "string") throw new SignInError("LOGIN_FAILED", "Sign-in failed");
  return {
    loginToken,
    username: typeof login["username"] === "string" ? login["username"] : credentials.username,
    expiresAt: typeof login["expiresAt"] === "number" ? login["expiresAt"] : undefined,
    wallets: Array.isArray(login["wallets"]) ? login["wallets"].filter((w): w is string => typeof w === "string") : [],
  };
}

async function signSiweMessage(options: {
  readonly apiUrl: string;
  readonly address: `0x${string}`;
  readonly chainId: number;
  readonly statement: string;
  readonly signMessage: (message: string) => Promise<`0x${string}`>;
  readonly origin?: string;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
}): Promise<{ message: string; signature: `0x${string}` }> {
  const doFetch = fetchOf(options);
  const nonceResponse = await doFetch(`${options.apiUrl}/auth/nonce`, { headers: { accept: "application/json" } });
  if (!nonceResponse.ok) throw new SignInError(`http_${nonceResponse.status}`, "Could not start the wallet step");
  const { nonce, domain, chainIds } = (await nonceResponse.json()) as {
    nonce: string;
    domain: string;
    chainIds: readonly number[];
  };
  if (!chainIds.includes(options.chainId)) {
    throw new SignInError("CHAIN_NOT_ALLOWED", `Switch your wallet to one of these networks: ${chainIds.join(", ")}`);
  }
  const message = createSiweMessage({
    domain,
    address: options.address,
    uri: options.origin ?? window.location.origin,
    version: "1",
    chainId: options.chainId,
    nonce,
    issuedAt: options.now?.() ?? new Date(),
    statement: options.statement,
  });
  const signature = await options.signMessage(message);
  return { message, signature };
}

/** Step 2: the connected wallet signs a SIWE message, spending the login token for a session. */
export async function signInWallet(
  options: Omit<AccountSignInOptions, "username" | "password" | "createAccount"> & { readonly loginToken: string },
): Promise<AuthSession> {
  const post = poster(options.apiUrl, fetchOf(options));
  const { message, signature } = await signSiweMessage({
    ...options,
    statement: "Sign in to your wallet assistant. This does not send anything or cost gas.",
  });
  const session = await post("/auth/siwe", { loginToken: options.loginToken, message, signature, accountType: "eoa" });
  if (typeof session["token"] !== "string") throw new SignInError("SIGN_IN_FAILED", "Sign-in was refused");
  return {
    token: session["token"],
    expiresAt: Number(session["expiresAt"]),
    address: String(session["address"]),
    chainId: Number(session["chainId"]),
  };
}

/** Reset a forgotten password by signing a SIWE message with a wallet already linked to `username`. */
export async function resetPasswordWithWallet(options: {
  readonly apiUrl: string;
  readonly username: string;
  readonly newPassword: string;
  readonly address: `0x${string}`;
  readonly chainId: number;
  readonly signMessage: (message: string) => Promise<`0x${string}`>;
  readonly origin?: string;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
}): Promise<{ userId: string; username: string }> {
  const post = poster(options.apiUrl, fetchOf(options));
  const { message, signature } = await signSiweMessage({
    ...options,
    statement: "Reset password for your wallet assistant account. This does not send anything or cost gas.",
  });
  const result = await post("/auth/reset-password", {
    username: options.username.trim(),
    newPassword: options.newPassword,
    message,
    signature,
  });
  return {
    userId: String(result["userId"] ?? ""),
    username: String(result["username"] ?? options.username.trim()),
  };
}

/** Step 2 (fast path): resume a session for a wallet already linked to this account without a SIWE signature. */
export async function resumeWalletSession(options: {
  readonly apiUrl: string;
  readonly loginToken: string;
  readonly address: `0x${string}`;
  readonly chainId: number;
  readonly fetch?: Fetch;
}): Promise<AuthSession> {
  const post = poster(options.apiUrl, fetchOf(options));
  const session = await post("/auth/resume", {
    loginToken: options.loginToken,
    address: options.address,
    chainId: options.chainId,
    accountType: "eoa",
  });
  if (typeof session["token"] !== "string") throw new SignInError("SIGN_IN_FAILED", "Sign-in was refused");
  return {
    token: session["token"],
    expiresAt: Number(session["expiresAt"]),
    address: String(session["address"]),
    chainId: Number(session["chainId"]),
  };
}

/** Both steps in one call. */
export async function signInWithAccount(options: AccountSignInOptions): Promise<AuthSession> {
  const { loginToken } = await logInAccount(options);
  return signInWallet({ ...options, loginToken });
}
