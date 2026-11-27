import { useCallback, useEffect, useState } from "react";
import { useConnection, useSignMessage } from "wagmi";

import { appConfig } from "../../config/env";
import { sessionFits, sessionStore, signIn, SignInError, type AuthSession } from "./session";

export interface AuthSessionState {
  /** A usable session for the connected wallet, or undefined (not signed in, other wallet, expired). */
  readonly session: AuthSession | undefined;
  readonly signingIn: boolean;
  readonly error: string | undefined;
  signIn(): Promise<void>;
  /** Forget the session (e.g. the server said the token is no longer valid). */
  signOut(): void;
}

/** Sign-in for the connected wallet. A session for another address, or an expired one, does not count. */
export function useAuthSession(): AuthSessionState {
  const { address, chainId } = useConnection();
  const { signMessageAsync } = useSignMessage();
  const [stored, setStored] = useState<AuthSession | undefined>(() => sessionStore.load(address, chainId));
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (address) {
      setStored(sessionStore.activate(address, chainId));
    } else {
      setStored(undefined);
    }
  }, [address, chainId]);

  useEffect(() => sessionStore.subscribe(() => {
    setStored(address ? sessionStore.load(address, chainId) : undefined);
  }), [address, chainId]);

  const run = useCallback(async () => {
    if (!address || chainId === undefined) {
      setError("Connect your wallet first.");
      return;
    }
    setSigningIn(true);
    setError(undefined);
    try {
      const session = await signIn({
        apiUrl: appConfig.apiUrl,
        address,
        chainId,
        signMessage: (message) => signMessageAsync({ message }),
      });
      sessionStore.save(session);
      setStored(session);
    } catch (caught) {
      setError(
        caught instanceof SignInError
          ? caught.message
          : (caught as { name?: string })?.name === "UserRejectedRequestError"
            ? "You declined the sign-in request in your wallet."
            : "Sign-in failed. Is the API running?",
      );
    } finally {
      setSigningIn(false);
    }
  }, [address, chainId, signMessageAsync]);

  const signOut = useCallback(() => {
    if (address) sessionStore.clear(address, chainId);
    else sessionStore.clear();
    setStored(undefined);
  }, [address, chainId]);

  return {
    session: sessionFits(stored, address, chainId) ? stored : undefined,
    signingIn,
    error,
    signIn: run,
    signOut,
  };
}
