import { useCallback, useEffect, useMemo, useState } from "react";
import { LogOut } from "lucide-react";
import { useConnect, useConnection, useConnectors, useSignMessage } from "wagmi";

import { appConfig } from "../../config/env";
import { ChatView } from "../../pages/ChatPage";
import { sessionFits, sessionStore, SignInError, type AuthSession } from "../auth/session";
import { wagmiConfig } from "../wallet/wagmi";
import { signInWithAccount } from "./accountSignIn";
import { createLiveChatBackend } from "./backend";
import { ChatSocket } from "./chatSocket";

/**
 * Live chat: connect the wallet → sign in (account + wallet) → chat over the API host's WebSocket.
 * The session is the same one the ticket screen uses (features/auth sessionStore), so one sign-in serves both.
 */
export function LiveChat() {
  if (!wagmiConfig) {
    return (
      <Gate title="Chat is not configured">
        <p className="notice warn">
          No chain is configured. Set VITE_CHAIN_IDS and VITE_RPC_URL_&lt;id&gt; for each chain (see frontend/.env.example).
        </p>
      </Gate>
    );
  }
  return <LiveChatWithWallet />;
}

function LiveChatWithWallet() {
  const { address, chainId, isConnected } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const { signMessageAsync } = useSignMessage();
  const [stored, setStored] = useState<AuthSession | undefined>(() => sessionStore.load());
  const session = sessionFits(stored, address) ? stored : undefined;
  const token = session?.token;

  const signOut = useCallback(() => {
    sessionStore.clear();
    setStored(undefined);
  }, []);

  // One chat socket per session token; signing in again (or out) replaces it.
  const socket = useMemo(
    () => (token ? new ChatSocket({ url: appConfig.wsUrl, getToken: () => token, onAuthLost: signOut }) : undefined),
    [token, signOut],
  );
  useEffect(() => () => socket?.close(), [socket]);
  const backend = useMemo(() => (socket ? createLiveChatBackend(socket) : undefined), [socket]);

  if (!isConnected || !address) {
    return (
      <Gate title="Connect your wallet">
        <p className="muted">Your wallet identifies you to the assistant. Nothing is signed or sent yet.</p>
        <div className="row">
          {connectors.map((connector) => (
            <button
              key={connector.uid}
              type="button"
              className="primary"
              disabled={connect.isPending}
              onClick={() => connect.mutate({ connector })}
            >
              Connect {connector.name}
            </button>
          ))}
        </div>
      </Gate>
    );
  }

  if (!session || !backend) {
    return (
      <SignInForm
        address={address}
        onSignIn={async (username, password, createAccount) => {
          if (chainId === undefined) throw new SignInError("NO_CHAIN", "Your wallet has no network selected.");
          const next = await signInWithAccount({
            apiUrl: appConfig.apiUrl,
            username,
            password,
            createAccount,
            address,
            chainId,
            signMessage: (message) => signMessageAsync({ message }),
          });
          sessionStore.save(next);
          setStored(next);
        }}
      />
    );
  }

  return (
    <ChatView
      key={session.token}
      backend={backend}
      account={
        <button className="icon-button" title={`Signed in as ${session.address}. Sign out`} aria-label="Sign out" onClick={signOut}>
          <LogOut size={19} />
        </button>
      }
    />
  );
}

function SignInForm({
  address,
  onSignIn,
}: {
  address: string;
  onSignIn: (username: string, password: string, createAccount: boolean) => Promise<void>;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [createAccount, setCreateAccount] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();

  async function submit() {
    setWorking(true);
    setError(undefined);
    try {
      await onSignIn(username, password, createAccount);
    } catch (caught) {
      setError(
        caught instanceof SignInError
          ? caught.message
          : (caught as { name?: string })?.name === "UserRejectedRequestError"
            ? "You declined the signature in your wallet."
            : "Sign-in failed. Is the API running?",
      );
    } finally {
      setWorking(false);
    }
  }

  return (
    <Gate title={createAccount ? "Create your account" : "Sign in"}>
      <p className="muted">
        Then your wallet asks you to sign a short message proving you own <code>{address}</code>. It sends nothing and
        costs no gas.
      </p>
      <form
        className="panel"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          Username
          <input value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} required />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            autoComplete={createAccount ? "new-password" : "current-password"}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <p className="notice warn">{error}</p>}
        <div className="row">
          <button type="submit" className="primary" disabled={working || !username.trim() || !password}>
            {working ? "Waiting for your wallet…" : createAccount ? "Create account and sign in" : "Sign in"}
          </button>
          <button type="button" className="text-button" disabled={working} onClick={() => setCreateAccount(!createAccount)}>
            {createAccount ? "I already have an account" : "Create an account"}
          </button>
        </div>
      </form>
    </Gate>
  );
}

function Gate({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="page-content">
      <div className="execution-view">
        <div className="panel card">
          <h1>{title}</h1>
          {children}
        </div>
      </div>
    </div>
  );
}
