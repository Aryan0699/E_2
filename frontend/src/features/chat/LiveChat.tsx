import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, LogOut, ShieldCheck, Signature, Wallet, Waypoints } from "lucide-react";
import {
  useConnect,
  useConnection,
  useConnections,
  useConnectors,
  useSignMessage,
  useSwitchChain,
  useSwitchConnection,
} from "wagmi";

import { executionController } from '../execution/controller';
import { SimulationPreview } from '../execution/SimulationPreview';
import { ExecutionPanel } from '../execution/ExecutionPanel';
import { appConfig } from "../../config/env";
import { EthMark, Loading } from "../../components/common/UI";
import { ChatView } from "../../pages/ChatPage";
import { sessionStore, SignInError } from "../auth/session";
import { wagmiConfig } from "../wallet/wagmi";
import { signInWithAccount } from "./accountSignIn";
import { createLiveChatBackend } from "./backend";
import type { useExecutionSession } from "../execution/ExecutionView";
import type { ChatBackend } from "./backend";
import { useChatSession } from "./useChatSession";
import { publishChatNav, resetChatNav } from "./chatNav";
import { navigateToChat, parseCurrentRoute } from "../../app/router";
import type { ReactNode } from "react";

/**
 * Live chat: connect the wallet → sign in (account + wallet) → chat over the API host's WebSocket.
 * The session is the same one the ticket screen uses (features/auth sessionStore), so one sign-in serves both.
 */
type ReviewedPreviews = Readonly<Record<string, { simulationId: string; token: string }>>;
type ChatProps = { visible: boolean; execution?: ReturnType<typeof useExecutionSession> };

export function LiveChat({ visible, execution }: ChatProps) {
  if (!wagmiConfig || !execution) {
    if (!visible) return null;
    return (
      <Gate title="Chat is not configured">
        <p className="notice warn">
          No chain is configured. Set VITE_CHAIN_IDS and VITE_RPC_URL_&lt;id&gt; for each chain (see frontend/.env.example).
        </p>
      </Gate>
    );
  }
  return <LiveChatWithWallet visible={visible} execution={execution} />;
}

function LiveChatWithWallet({ visible, execution }: { visible: boolean; execution: NonNullable<ChatProps['execution']> }) {
  const { address, chainId, connector: activeConnector, isConnected, status } = useConnection();
  const connections = useConnections();
  const connectors = useConnectors();
  const connect = useConnect();
  const switchChain = useSwitchChain();
  const switchConnection = useSwitchConnection();
  const { signMessageAsync } = useSignMessage();
  const { session, signOut } = execution.auth;
  const token = session?.token;
  const [previews, setPreviews] = useState<ReviewedPreviews>({});
  // The latest ticket per chat, shown as a card under the reply (this browser session).
  const [tickets, setTickets] = useState<Readonly<Record<string, string>>>({});
  const socket = execution.client;
  const backend = useMemo(() => {
    if (!socket || !token) return undefined;
    return createLiveChatBackend(socket, async (chatSessionId, file, signal) => {
      const query = new URLSearchParams({ chatSessionId });
      const response = await fetch(`${appConfig.apiUrl.replace(/\/$/, "")}/chat/uploads?${query}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
        body: file,
        signal,
      });
      const result = await response.json().catch(() => undefined);
      if (!response.ok || typeof result?.uploadId !== "string") {
        throw new Error(result?.error?.message ?? result?.message ?? "Could not upload the attachment");
      }
      return result.uploadId;
    }, {
      onTicketReady: (id, chatId, mode) => { if (mode !== 'autopay') executionController.requestStart(id); setTickets((previous) => ({ ...previous, [chatId]: id })); },
      onSimulationReady: (simulationId, chatId) => setPreviews((previous) => ({ ...previous, [chatId]: { simulationId, token } })),
    });
  }, [socket, token]);

  // The sidebar's account row and Settings show and control the signed-in wallet.
  const sessionAddress = session?.address;
  const chainName = appConfig.chains.find((chain) => chain.id === chainId)?.name;
  const walletActions = useRef({ connect, switchConnection, connectors, connections, signOut });
  walletActions.current = { connect, switchConnection, connectors, connections, signOut };
  const providerKey = connectors.map((c) => `${c.uid}:${connections.find((x) => x.connector.uid === c.uid)?.accounts[0] ?? ""}`).join("|");
  useEffect(() => {
    if (!sessionAddress) {
      publishChatNav({ wallet: undefined });
      return;
    }
    const { connectors: list, connections: active } = walletActions.current;
    publishChatNav({
      wallet: {
        address: sessionAddress,
        chainName,
        connectorName: activeConnector?.name,
        connectorUid: activeConnector?.uid,
        providers: list.map((connector) => {
          const connected = active.find((c) => c.connector.uid === connector.uid)?.accounts[0];
          const isActive = connector.uid === activeConnector?.uid;
          return {
            uid: connector.uid,
            name: connector.name,
            active: isActive,
            status: isActive ? "Active" : connected ? `Connected · ${connected.slice(0, 6)}…${connected.slice(-4)}` : "Available",
          };
        }),
        switchProvider: (uid) => {
          const { connect: c, switchConnection: sc, connectors: all, connections: open } = walletActions.current;
          const connector = all.find((x) => x.uid === uid);
          if (!connector) return;
          if (open.some((x) => x.connector.uid === uid)) sc.mutate({ connector });
          else c.mutate({ connector });
        },
        signOut: () => walletActions.current.signOut(),
      },
    });
  }, [sessionAddress, chainName, activeConnector?.name, activeConnector?.uid, providerKey]);

  if (!visible && !backend) return null;

  // While Wagmi is reconnecting to the injected wallet on page reload, keep the chat frame with loading spinner
  if (status === "reconnecting" || status === "connecting") {
    if (!visible) return null;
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
      <Gate step={1} title="Your Ethereum AI Wallet Assistant"
        subtitle="Send, swap and check your wallet by chatting. Your wallet identifies you; nothing is signed or sent yet.">
        <ul className="onboarding-features">
          <li><ShieldCheck size={18} /><span><strong>You approve every transaction</strong><small>Each one waits for your signature in your wallet.</small></span></li>
          <li><Waypoints size={18} /><span><strong>Simulated before you sign</strong><small>See what a transaction will do before it reaches the chain.</small></span></li>
          <li><Signature size={18} /><span><strong>Your limits apply</strong><small>Transfer policies and blocked recipients are checked first.</small></span></li>
        </ul>
        <div className="onboarding-label">Connect a wallet</div>
        <div className="connector-list">
          {connectors.map((connector) => (
            <button
              key={connector.uid}
              type="button"
              className="connector-tile"
              disabled={connect.isPending}
              onClick={() => connect.mutate({ connector })}
            >
              <Wallet size={18} />
              <span>{connector.name}</span>
              <small>{connect.isPending && connect.variables?.connector === connector ? "Waiting for wallet…" : "Connect"}</small>
            </button>
          ))}
        </div>
        {connect.error && <p className="notice warn">The wallet did not connect. Try again, and approve the request in your wallet.</p>}
      </Gate>
    );
  }

  const chainSupported = chainId !== undefined && appConfig.chains.some((chain) => chain.id === chainId);
  if (!chainSupported) {
    return (
      <Gate step={2} title="Switch network" subtitle="Your wallet is connected, but to a network this app does not support. Choose a supported one.">
        <p className="wallet-pill mono"><span className="pulse-dot" /> {address.slice(0, 6)}…{address.slice(-4)}</p>
        {switchChain.error && <p className="notice warn">Your wallet could not switch networks. Try again in the wallet.</p>}
        <div className="connector-list">
          {appConfig.chains.map((chain) => (
            <button
              key={chain.id}
              type="button"
              className="connector-tile"
              disabled={switchChain.isPending}
              onClick={() => switchChain.mutate({ chainId: chain.id })}
            >
              <EthMark className="connector-mark" />
              <span>{chain.name}</span>
              <small className="mono">Chain {chain.id}</small>
            </button>
          ))}
        </div>
        {switchChain.isPending && <p className="muted">Waiting for your wallet…</p>}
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
        }}
      />
    );
  }

  return (
    <ChatSession
      key={session.token}
      visible={visible}
      backend={backend}
      previews={previews}
      ticketCard={(chatId) => tickets[chatId]
        ? <ExecutionPanel key={tickets[chatId]} variant="card" api={execution.api} client={execution.client!} ticketId={tickets[chatId]!} />
        : undefined}
      token={session.token}
      account={visible && (
        <WalletMenu
          address={session.address}
          chainName={chainName}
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
      )}
    />
  );
}

function ChatSession({ backend, visible, account, previews, ticketCard, token }: { backend: ChatBackend; visible: boolean; account: ReactNode; previews: ReviewedPreviews; ticketCard: (chatId: string) => ReactNode; token: string }) {
  const chat = useChatSession(backend, visible);
  const [advancedMode, setAdvancedMode] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void backend.advancedMode?.().then((enabled) => {
      if (!cancelled) setAdvancedMode(enabled);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [backend]);
  // Handlers read the latest session through a ref, so publishing them does not loop.
  const latest = useRef(chat);
  latest.current = chat;
  useEffect(() => {
    publishChatNav({
      open: (chatId) => {
        latest.current.setError("");
        latest.current.setFailed(undefined);
        navigateToChat(chatId, false);
      },
      newChat: () => {
        if (parseCurrentRoute().view !== "chat") navigateToChat(undefined, false);
        latest.current.newChat();
      },
      rename: (chatId, title) => latest.current.renameChat(chatId, title),
      remove: (chatId) => latest.current.deleteChat(chatId),
      setAdvancedMode: async (enabled) => {
        if (!backend.setAdvancedMode) return;
        setAdvancedMode(await backend.setAdvancedMode(enabled));
      },
      supportsAdvancedMode: !!backend.setAdvancedMode,
    });
    return () => resetChatNav();
  }, [backend]);
  useEffect(() => {
    publishChatNav({
      ready: !chat.loading,
      conversations: chat.conversations,
      current: chat.current,
      busy: chat.busy || chat.loading,
      advancedMode,
    });
  }, [chat.loading, chat.conversations, chat.current, chat.busy, advancedMode]);
  const preview = chat.current ? previews[chat.current] : undefined;
  return visible ? <ChatView
    chat={chat}
    account={account}
    ticketCard={chat.current ? ticketCard(chat.current) : undefined}
    simulationPreview={preview?.token === token
      ? <SimulationPreview key={preview.simulationId} simulationId={preview.simulationId} token={token} />
      : undefined}
  /> : null;
}

function WalletMenu({
  address,
  chainName,
  connectorUid,
  connectorName,
  connectors,
  connections,
  connecting,
  onConnect,
  onSignOut,
}: {
  address: string;
  chainName?: string;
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
        <span className="network-dot" aria-hidden />
        <span className="wallet-network">{chainName ?? "Unknown network"}</span>
        <span className="wallet-divider" aria-hidden />
        <span className="mono">{shortAddress}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="wallet-menu-popover" role="menu">
          <div className="wallet-menu-current">
            <span>Active wallet{connectorName ? ` · ${connectorName}` : ""}</span>
            <strong className="mono">{shortAddress}</strong>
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
    <Gate step={3} title={createAccount ? "Create your account" : "Sign in"} subtitle="Your account keeps your chats, contacts and limits.">
      <p className="wallet-pill mono"><span className="pulse-dot" /> {address.slice(0, 6)}…{address.slice(-4)}</p>
      <form
        className="onboarding-form"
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
        <p className="onboarding-note">Your wallet will ask you to sign a message proving you own this address. It sends nothing and costs no gas.</p>
        {error && <p className="notice warn">{error}</p>}
        <div className="onboarding-actions">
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

const STEPS = ["Connect", "Network", "Sign in"];

function Gate({ title, subtitle, step, children }: { title: string; subtitle?: string; step?: number; children: React.ReactNode }) {
  return (
    <div className="onboarding">
      <div className="onboarding-card">
        {step !== undefined && (
          <div className="onboarding-progress" aria-label={`Step ${step} of ${STEPS.length}: ${STEPS[step - 1]}`}>
            {STEPS.map((name, index) => (
              <span key={name} className={index < step ? "done" : ""} />
            ))}
            <small>Step {step} of {STEPS.length}</small>
          </div>
        )}
        <div className="onboarding-mark"><EthMark /></div>
        <h1>{title}</h1>
        {subtitle && <p className="onboarding-subtitle">{subtitle}</p>}
        {children}
      </div>
    </div>
  );
}
