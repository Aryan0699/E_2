import { createSiweMessage } from "viem/siwe";

/** What the API host answers to a successful sign-in (core: POST /auth/login). */
export interface AuthSession {
  /** Bearer token for REST and the WebSocket. Never put it in a URL. */
  readonly token: string;
  /** Unix milliseconds. */
  readonly expiresAt: number;
  readonly address: string;
  readonly chainId: number;
}

export class SignInError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "SignInError";
  }
}

export interface SignInOptions {
  /** API host base, e.g. "/api". */
  readonly apiUrl: string;
  /** The connected wallet. */
  readonly address: `0x${string}`;
  readonly chainId: number;
  /** Asks the wallet to sign (wagmi signMessageAsync). The user sees the full message. */
  readonly signMessage: (message: string) => Promise<`0x${string}`>;
  /** Where the app runs; the server checks the SIWE domain it issued. Default window.location. */
  readonly origin?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

/**
 * Sign-In with Ethereum: nonce from the server → the wallet signs a SIWE message with the server's domain → the
 * server verifies it and returns a session token. The wallet's userId on the server is its lowercase address.
 */
export async function signIn(options: SignInOptions): Promise<AuthSession> {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const nonceResponse = await doFetch(`${options.apiUrl}/auth/nonce`, { headers: { accept: "application/json" } });
  if (!nonceResponse.ok) throw new SignInError(`http_${nonceResponse.status}`, "Could not start sign-in");
  const { nonce, domain, chainIds } = (await nonceResponse.json()) as {
    nonce: string;
    domain: string;
    chainIds: readonly number[];
  };
  if (!chainIds.includes(options.chainId)) {
    throw new SignInError("CHAIN_NOT_ALLOWED", `Switch your wallet to one of: ${chainIds.join(", ")}`);
  }

  const message = createSiweMessage({
    domain,
    address: options.address,
    uri: options.origin ?? window.location.origin,
    version: "1",
    chainId: options.chainId,
    nonce,
    issuedAt: options.now?.() ?? new Date(),
    statement: "Sign in to review and send your transactions. This does not send anything or cost gas.",
  });
  const signature = await options.signMessage(message);

  const login = await doFetch(`${options.apiUrl}/auth/login`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ message, signature, accountType: "eoa" }),
  });
  const body = (await login.json().catch(() => ({}))) as Partial<AuthSession> & { code?: string };
  if (!login.ok || typeof body.token !== "string") {
    throw new SignInError(body.code ?? `http_${login.status}`, "Sign-in was refused");
  }
  return {
    token: body.token,
    expiresAt: Number(body.expiresAt),
    address: String(body.address),
    chainId: Number(body.chainId),
  };
}

/** True while the session is usable for this wallet (same address, not expired). */
export function sessionFits(session: AuthSession | undefined, address: string | undefined, now = Date.now()): boolean {
  return (
    session !== undefined &&
    address !== undefined &&
    session.address.toLowerCase() === address.toLowerCase() &&
    session.expiresAt > now + 5_000
  );
}

const STORAGE_KEY = "wallet-agent.session";

/** The session for this tab (sessionStorage), so a reload does not ask for another signature. */
export const sessionStore = {
  load(): AuthSession | undefined {
    try {
      const raw = window.sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return undefined;
      const value = JSON.parse(raw) as AuthSession;
      return typeof value.token === "string" && value.expiresAt > Date.now() ? value : undefined;
    } catch {
      return undefined;
    }
  },
  save(session: AuthSession): void {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    } catch {
      /* storage unavailable (private mode): the session lives in memory only */
    }
  },
  clear(): void {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  },
};
