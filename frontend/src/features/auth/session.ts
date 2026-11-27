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

/** True while the session is usable for this wallet (same address, matching chainId if specified, not expired). */
export function sessionFits(
  session: AuthSession | undefined,
  address: string | undefined,
  chainId?: number | undefined,
  now = Date.now(),
): boolean {
  return (
    session !== undefined &&
    address !== undefined &&
    session.address.toLowerCase() === address.toLowerCase() &&
    (chainId === undefined || session.chainId === chainId) &&
    session.expiresAt > now + 5_000
  );
}

const STORAGE_KEY = "wallet-agent.session";
const MULTI_STORAGE_KEY = "wallet-agent.sessions";
const ACTIVE_ADDRESS_KEY = "wallet-agent.active-address";
const ACTIVE_KEY = "wallet-agent.active-key";

function sessionKey(address: string, chainId?: number): string {
  const addr = address.toLowerCase();
  return chainId !== undefined ? `${addr}:${chainId}` : addr;
}

function getStorage(type: "local" | "session"): Storage | undefined {
  try {
    const s = type === "local" ? window.localStorage : window.sessionStorage;
    const testKey = "__storage_test__";
    s.setItem(testKey, "1");
    s.removeItem(testKey);
    return s;
  } catch {
    return undefined;
  }
}

/** The session store supporting multiple wallets and chains across tabs (localStorage + sessionStorage). */
export const sessionStore = {
  subscribe(listener: () => void): () => void {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => undefined;
    window.addEventListener("wallet-session-changed", listener);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === MULTI_STORAGE_KEY || event.key === STORAGE_KEY) listener();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("wallet-session-changed", listener);
      window.removeEventListener("storage", onStorage);
    };
  },
  load(address?: string, chainId?: number): AuthSession | undefined {
    const now = Date.now();
    const storages = [getStorage("local"), getStorage("session")];
    const tryRead = (storage: Storage | undefined, requestedAddress?: string, requestedChainId?: number): AuthSession | undefined => {
      if (!storage) return undefined;
      // 1. Try multi-session map
      try {
        const rawMap = storage.getItem(MULTI_STORAGE_KEY);
        if (rawMap) {
          const map = JSON.parse(rawMap) as Record<string, AuthSession>;
          if (requestedAddress) {
            const addr = requestedAddress.toLowerCase();
            // Try specific address:chainId first if chainId provided
            if (requestedChainId !== undefined) {
              const exact = map[`${addr}:${requestedChainId}`];
              if (exact && typeof exact.token === "string" && Number(exact.expiresAt) > now) {
                return exact;
              }
            }
            // Fallback to plain address key if chain matches or wasn't specified
            const byAddr = map[addr];
            if (
              byAddr &&
              typeof byAddr.token === "string" &&
              Number(byAddr.expiresAt) > now &&
              (requestedChainId === undefined || byAddr.chainId === requestedChainId)
            ) {
              return byAddr;
            }
          }
        }
      } catch {
        /* Ignore malformed or unavailable browser storage. */
      }

      // 2. Fallback to legacy single session key
      try {
        const raw = storage.getItem(STORAGE_KEY);
        if (raw) {
          const value = JSON.parse(raw) as AuthSession;
          if (typeof value.token === "string" && Number(value.expiresAt) > now) {
            const matchesAddr = !requestedAddress || value.address.toLowerCase() === requestedAddress.toLowerCase();
            const matchesChain = requestedChainId === undefined || value.chainId === requestedChainId;
            if (matchesAddr && matchesChain) {
              return value;
            }
          }
        }
      } catch {
        /* Ignore malformed legacy storage. */
      }

      return undefined;
    };

    if (address) return storages.map((storage) => tryRead(storage, address, chainId)).find(Boolean);

    // Shared API clients do not know the connected wagmi address. Keep an explicit
    // active address / session key so they cannot accidentally use the wrong wallet.
    for (const storage of storages) {
      const activeKey = storage?.getItem(ACTIVE_KEY) ?? storage?.getItem(ACTIVE_ADDRESS_KEY) ?? undefined;
      if (!activeKey) continue;
      const [actAddr, actChainStr] = activeKey.split(":");
      const actChain = actChainStr ? Number(actChainStr) : undefined;
      const active = storages.map((candidate) => tryRead(candidate, actAddr, actChain)).find(Boolean);
      if (active) return active;
    }

    // Migrate the old single-session value. If there is no explicit active wallet,
    // do not silently choose another linked wallet for authenticated API calls.
    const legacy = storages.map((storage) => tryRead(storage)).find(Boolean);
    if (legacy) return legacy;
    return undefined;
  },

  /** Select the connected wallet and chain for REST calls that do not receive a wallet address. */
  activate(address: string, chainId?: number): AuthSession | undefined {
    const session = this.load(address, chainId);
    const update = (storage: Storage | undefined) => {
      if (!storage) return;
      try {
        if (session) {
          const key = sessionKey(session.address, session.chainId);
          storage.setItem(ACTIVE_KEY, key);
          storage.setItem(ACTIVE_ADDRESS_KEY, session.address.toLowerCase());
          storage.setItem(STORAGE_KEY, JSON.stringify(session));
        } else {
          // The user connected a wallet or chain that has no session yet. Do not let
          // address-less API clients continue under the previously active wallet.
          storage.removeItem(ACTIVE_KEY);
          storage.removeItem(ACTIVE_ADDRESS_KEY);
          storage.removeItem(STORAGE_KEY);
        }
      } catch {
        /* Storage can be unavailable in private browsing modes. */
      }
    };
    update(getStorage("local"));
    update(getStorage("session"));
    return session;
  },

  save(session: AuthSession): void {
    const compositeKey = sessionKey(session.address, session.chainId);
    const addressKey = session.address.toLowerCase();
    const update = (storage: Storage | undefined) => {
      if (!storage) return;
      try {
        let map: Record<string, AuthSession> = {};
        const rawMap = storage.getItem(MULTI_STORAGE_KEY);
        if (rawMap) {
          try {
            map = JSON.parse(rawMap) as Record<string, AuthSession>;
          } catch {
            /* Replace a malformed map with a fresh one. */
          }
        }
        map[compositeKey] = session;
        map[addressKey] = session;
        storage.setItem(MULTI_STORAGE_KEY, JSON.stringify(map));
        storage.setItem(ACTIVE_KEY, compositeKey);
        storage.setItem(ACTIVE_ADDRESS_KEY, addressKey);
        storage.setItem(STORAGE_KEY, JSON.stringify(session));
      } catch {
        /* Storage can be unavailable in private browsing modes. */
      }
    };

    update(getStorage("local"));
    update(getStorage("session"));
    if (typeof window !== "undefined") window.dispatchEvent?.(new Event("wallet-session-changed"));
  },

  clear(address?: string, chainId?: number): void {
    const clearStorage = (storage: Storage | undefined) => {
      if (!storage) return;
      try {
        if (address) {
          const addr = address.toLowerCase();
          const compositeKey = chainId !== undefined ? sessionKey(addr, chainId) : undefined;
          const rawMap = storage.getItem(MULTI_STORAGE_KEY);
          if (rawMap) {
            const map = JSON.parse(rawMap) as Record<string, AuthSession>;
            if (compositeKey) {
              delete map[compositeKey];
              if (map[addr]?.chainId === chainId) {
                delete map[addr];
              }
            } else {
              delete map[addr];
              for (const k of Object.keys(map)) {
                if (k.startsWith(`${addr}:`)) delete map[k];
              }
            }
            storage.setItem(MULTI_STORAGE_KEY, JSON.stringify(map));
          }
          const raw = storage.getItem(STORAGE_KEY);
          if (raw) {
            const val = JSON.parse(raw) as AuthSession;
            if (val.address.toLowerCase() === addr && (chainId === undefined || val.chainId === chainId)) {
              storage.removeItem(STORAGE_KEY);
            }
          }
          if (storage.getItem(ACTIVE_ADDRESS_KEY)?.toLowerCase() === addr) {
            storage.removeItem(ACTIVE_ADDRESS_KEY);
            storage.removeItem(ACTIVE_KEY);
          }
        } else {
          storage.removeItem(MULTI_STORAGE_KEY);
          storage.removeItem(STORAGE_KEY);
          storage.removeItem(ACTIVE_KEY);
          storage.removeItem(ACTIVE_ADDRESS_KEY);
        }
      } catch {
        /* Clearing an unavailable or malformed store is best effort. */
      }
    };

    clearStorage(getStorage("local"));
    clearStorage(getStorage("session"));
    if (typeof window !== "undefined") window.dispatchEvent?.(new Event("wallet-session-changed"));
  },
};
