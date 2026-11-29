import { SimulationPreview } from '../execution/SimulationPreview';
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, LogOut, Wallet } from "lucide-react";
import {
  useConnect,
  useConnection,
  useConnections,
  useConnectors,
  useSignMessage,
  useSwitchChain,
  useSwitchConnection,
} from "wagmi";

import { appConfig } from "../../config/env";
import { Loading, Modal } from "../../components/common/UI";
import { ExecutionView } from '../execution/ExecutionView';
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
  const { address, chainId, connector: activeConnector, isConnected, status } = useConnection();
  const connections = useConnections();
  const connectors = useConnectors();
  const connect = useConnect();
  const switchChain = useSwitchChain();
  const switchConnection = useSwitchConnection();
  const { signMessageAsync } = useSignMessage();
  const [stored, setStored] = useState<AuthSession | undefined>(() => sessionStore.load(address, chainId));

  // Sync stored session whenever address or chainId changes (e.g. user switched account or network in MetaMask)
  useEffect(() => {
    if (address) {
      setStored(sessionStore.activate(address, chainId));
    } else if (status === "disconnected") {
      setStored(undefined);
    }
  }, [address, chainId, status]);

  const session = sessionFits(stored, address, chainId) ? stored : undefined;
  const token = session?.token;
  const [readySimulation, setReadySimulation] = useState<{ id: string; token: string }>();
  const [readyTicket, setReadyTicket] = useState<{ id: string; token: string }>();

  const signOut = useCallback(() => {
    if (address) sessionStore.clear(address, chainId);
    else sessionStore.clear();
    setStored(undefined);
  }, [address, chainId]);

  // One chat socket per session token; signing in again (or out) replaces it.
  const socket = useMemo(
    () => (token ? new ChatSocket({ url: appConfig.wsUrl, getToken: () => token, onAuthLost: signOut }) : undefined),
    [token, signOut],
  );
  useEffect(() => () => socket?.close(), [socket]);
  const backend = useMemo(() => (socket ? createLiveChatBackend(socket, { onSimulationReady: (id) => { if (token) setReadySimulation({ id, token }); }, onTicketReady: (id) => {
    setReadySimulation(undefined);
    if (token) setReadyTicket({ id, token });
  } }) : undefined), [socket, token]);

  // While Wagmi is reconnecting to the injected wallet on page reload, keep the chat frame with loading spinner
  if (status === "reconnecting" || status === "connecting") {
    return (
      <div className="chat-page">
        <header className="chat-header">
          <div>
            <h1>Wallet assistant</h1>
          </div>
        </header>
        <div className="chat-scroll">
          <Loading />
        </div>
      </div>
    );
  }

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

  const chainSupported = chainId !== undefined && appConfig.chains.some((chain) => chain.id === chainId);
  if (!chainSupported) {
    return (
      <Gate title="Switch network">
        <p className="muted">
          Your wallet is connected, but this network is not supported for sign-in. Choose one of the configured
          networks below.
        </p>
        {switchChain.error && <p className="notice warn">Your wallet could not switch networks. Try again in the wallet.</p>}
        <div className="row">
          {appConfig.chains.map((chain) => (
            <button
              key={chain.id}
              type="button"
              className="primary"
              disabled={switchChain.isPending}
              onClick={() => switchChain.mutate({ chainId: chain.id })}
            >
              {switchChain.isPending ? "Waiting for your wallet…" : `Switch to ${chain.name}`}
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
    <>
    {readySimulation && readySimulation.token === token && <SimulationPreview key={readySimulation.id} simulationId={readySimulation.id} token={token!} />}
    <ChatView
      key={session.token}
      backend={backend}
      account={
        <WalletMenu
          address={session.address}
          connectorUid={activeConnector?.uid}
          connectorName={activeConnector?.name}
          connectors={connectors}
          connections={connections}
          connecting={connect.isPending || switchConnection.isPending}
          onConnect={(connector) => {
            const alreadyConnected = connections.some((connection) => connection.connector.uid === connector.uid);
            if (alreadyConnected) switchConnection.mutate({ connector });
            else connect.mutate({ connector });
          }}
          onSignOut={signOut}
        />
      }
    />
    {readyTicket && readyTicket.token === token && <Modal title="Transaction results" onClose={() => setReadyTicket(undefined)}>
      <ExecutionView key={readyTicket.id} initialTicketId={readyTicket.id} autoStart />
    </Modal>}
    </>
  );
}

function WalletMenu({
  address,
  connectorUid,
  connectorName,
  connectors,
  connections,
  connecting,
  onConnect,
  onSignOut,
}: {
  address: string;
  connectorUid?: string;
  connectorName?: string;
  connectors: ReturnType<typeof useConnectors>;
  connections: ReturnType<typeof useConnections>;
  connecting: boolean;
  onConnect: (connector: ReturnType<typeof useConnectors>[number]) => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const shortAddress = `${address.slice(0, 6)}…${address.slice(-4)}`;

  return (
    <div className="wallet-menu">
      <button
        type="button"
        className="wallet-menu-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
      >
        <Wallet size={16} />
        <span>{shortAddress}</span>
        {connectorName && <small>{connectorName}</small>}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="wallet-menu-popover" role="menu">
          <div className="wallet-menu-current">
            <span>Active wallet</span>
            <strong>{shortAddress}</strong>
          </div>
          <div className="wallet-menu-label">Switch wallet provider</div>
          {connectors.map((connector) => {
            const current = connector.uid === connectorUid;
            const connection = connections.find((candidate) => candidate.connector.uid === connector.uid);
            const connectedAddress = connection?.accounts[0];
            const status = current
              ? "Active"
              : connectedAddress
                ? `Connected · ${connectedAddress.slice(0, 6)}…${connectedAddress.slice(-4)}`
                : "Available";
            return (
              <button
                key={connector.uid}
                type="button"
                role="menuitem"
                disabled={connecting || current}
                onClick={() => {
                  onConnect(connector);
                  setOpen(false);
                }}
              >
                <span className="wallet-menu-provider">
                  <strong>{connector.name}</strong>
                  <small>{status}</small>
                </span>
                {current && <Check size={15} aria-label="Active" />}
              </button>
            );
          })}
          <button
            type="button"
            className="wallet-menu-signout"
            role="menuitem"
            onClick={() => {
              onSignOut();
              setOpen(false);
            }}
          >
            <LogOut size={15} />
            <span>Sign out this wallet</span>
          </button>
        </div>
      )}
    </div>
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
