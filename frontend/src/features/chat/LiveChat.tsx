import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, LogOut, Plus, ShieldCheck, Signature, SquareTerminal, Wallet } from "lucide-react";
import {
  useConnect,
  useConnection,
  useConnections,
  useConnectors,
  useDisconnect,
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
import { logInAccount, resetPasswordWithWallet, resumeWalletSession, signInWallet, type AccountLogin } from "./accountSignIn";
import { createLiveChatBackend } from "./backend";
import type { useExecutionSession } from "../execution/ExecutionView";
import type { ChatBackend } from "./backend";
import { useChatSession } from "./useChatSession";
import { publishChatNav, resetChatNav } from "./chatNav";
import { navigateToChat, navigateToPage, parseCurrentRoute } from "../../app/router";
import type { ReactNode } from "react";

/**
 * Live chat: sign in to the account → connect a wallet → the wallet signs (SIWE) → chat over the API host's WebSocket.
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
  /** The finished password step, waiting for the wallet to sign. */
  const [login, setLogin] = useState<AccountLogin>();
  /** Why the flow went back to the account step (the login token is spent by any wallet-step attempt). */
  const [restartReason, setRestartReason] = useState<string>();
  /** Set from the account step until the wallet signs, so a saved session can never skip the remaining steps. */
  const [onboarding, setOnboarding] = useState(false);
  /** The user pressed Continue on the network step. */
  const [networkConfirmed, setNetworkConfirmed] = useState(false);
  const disconnect = useDisconnect();
  const [previews, setPreviews] = useState<ReviewedPreviews>({});
  const clearPreview = useCallback((chatId: string) => {
    setPreviews((previous) => {
      if (!previous[chatId]) return previous;
      const { [chatId]: _preview, ...rest } = previous;
      return rest;
    });
  }, []);
  // The latest ticket per chat, shown as a card under the reply (this browser session).
  const [tickets, setTickets] = useState<Readonly<Record<string, { id: string; final: boolean }>>>({});
  const socket = execution.client;
  const backend = useMemo(() => {
    if (!socket || !token) return undefined;
    const uploadBase = `${appConfig.apiUrl.replace(/\/$/, "")}/chat/uploads`;
    return createLiveChatBackend(socket, async (chatSessionId, file, signal) => {
      const query = new URLSearchParams({ chatSessionId, filename: file.name });
      const response = await fetch(`${uploadBase}?${query}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: file,
        signal,
      });
      const result = await response.json().catch(() => undefined);
      if (!response.ok || typeof result?.uploadId !== "string") {
        throw new Error(result?.error?.message ?? result?.message ?? "Could not upload the attachment");
      }
      return result.uploadId;
    }, {
      onTicketReady: (id, chatId, mode) => {
        clearPreview(chatId);
        if (mode !== 'autopay') executionController.requestStart(id);
        setTickets((previous) => ({ ...previous, [chatId]: { id, final: false } }));
      },
      onSimulationReady: (simulationId, chatId) => setPreviews((previous) => ({ ...previous, [chatId]: { simulationId, token } })),
      async uploadCapacity(chatSessionId) {
        const query = new URLSearchParams({ chatSessionId });
        const response = await fetch(`${uploadBase}/capacity?${query}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await response.json().catch(() => undefined);
        if (!response.ok || typeof result?.remaining !== "number") {
          throw new Error(result?.error?.message ?? result?.message ?? "Could not check attachment capacity");
        }
        return result.remaining;
      },
      async discardUpload(chatSessionId, uploadId) {
        const query = new URLSearchParams({ chatSessionId });
        const response = await fetch(`${uploadBase}/${encodeURIComponent(uploadId)}?${query}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) throw new Error("Could not release the attachment");
      },
    });
  }, [socket, token, clearPreview]);

  // The sidebar's account row and Settings show and control the signed-in wallet.
  const sessionAddress = session?.address;
  const chainName = appConfig.chains.find((chain) => chain.id === chainId)?.name;
  const walletActions = useRef({ connect, switchConnection, connectors, connections, signOut, switchChain });
  walletActions.current = { connect, switchConnection, connectors, connections, signOut, switchChain };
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
        chainId,
        networks: appConfig.chains.map((chain) => ({ id: chain.id, name: chain.name })),
        switchNetwork: (id) => walletActions.current.switchChain.mutate({ chainId: id }),
      },
    });
  }, [sessionAddress, chainName, chainId, activeConnector?.name, activeConnector?.uid, providerKey]);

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

  const chainSupported = chainId !== undefined && appConfig.chains.some((chain) => chain.id === chainId);
  const connectorTiles = (
    <ConnectorList
      connectors={connectors}
      pendingUid={connect.isPending ? (connect.variables?.connector as { uid?: string } | undefined)?.uid ?? "" : undefined}
      onConnect={(connector) => connect.mutate({ connector })}
    />
  );

  // First visit: account (username + password) → connect a wallet → supported network → the wallet signs.
  // While a password step is pending (`login`), stay in onboarding even if the connected wallet has a saved
  // session from before: that session may belong to another account, and the user asked to sign in now.
  if (!session || !backend || login || onboarding) {
    if (!visible) return null;
    // Last step, once the wallet has signed: set up limits now, or skip to the chat.
    if (onboarding && session && !login) {
      return (
        <PolicyStep
          onSetUp={() => { setOnboarding(false); navigateToPage("Settings", false, "permissions"); }}
          onSkip={() => setOnboarding(false)}
        />
      );
    }
    if (!login) {
      return (
        <AccountStep
          notice={restartReason}
          onDone={async (next) => {
            setRestartReason(undefined);
            const alreadyLinked =
              isConnected &&
              !!address &&
              chainSupported &&
              chainId !== undefined &&
              next.wallets.some((wallet) => wallet.toLowerCase() === address.toLowerCase());
            if (alreadyLinked) {
              const resumed = await resumeWalletSession({
                apiUrl: appConfig.apiUrl,
                loginToken: next.loginToken,
                address,
                chainId,
              });
              sessionStore.save(resumed);
              return;
            }
            setOnboarding(true);
            setLogin(next);
          }}
        />
      );
    }
    // Each Back goes exactly one step back: 2 → 1 forgets the password step, 3 → 2 disconnects the wallet,
    // 4 → 3 reopens the network choice.
    const backToAccount = () => { setLogin(undefined); setNetworkConfirmed(false); };
    const backToWallet = () => { setNetworkConfirmed(false); disconnect.mutate(); };
    const backToNetwork = () => setNetworkConfirmed(false);
    if (!isConnected || !address) {
      return (
        <Gate step={2} title="Connect your wallet" onBack={backToAccount}
          subtitle={<>Signed in as <span className="onboarding-user">{login.username}</span>. Choose the wallet to use with this account. Your keys never leave it.</>}>
          <FeatureCard icon={<ShieldCheck size={20} />} tone="policy" title="Zero Unapproved Actions" badge="Policy"
            text="Every transaction requires explicit signature confirmation." />
          {connectorTiles}
          {login.wallets.length > 0 && (
            <p className="onboarding-note">
              Wallets on this account:{" "}
              {login.wallets.map((wallet) => <span key={wallet} className="onboarding-address mono">{short(wallet)}</span>)}
            </p>
          )}
          {connect.error && <p className="notice warn">The wallet did not connect. Try again, and approve the request in your wallet.</p>}
        </Gate>
      );
    }
    if (!chainSupported || !networkConfirmed) {
      return (
        <NetworkStep step={3} address={address} chainId={chainId} supported={chainSupported}
          switchChain={switchChain} onBack={backToWallet} onContinue={() => setNetworkConfirmed(true)} />
      );
    }
    const linked = login.wallets.some((wallet) => wallet.toLowerCase() === address.toLowerCase());
    return (
      <SignStep
        username={login.username}
        address={address}
        chainName={chainName}
        linked={linked}
        hasOtherWallets={login.wallets.length > 0}
        onBack={backToNetwork}
        onChangeWallet={() => { setNetworkConfirmed(false); disconnect.mutate(); }}
        onSign={async () => {
          if (chainId === undefined) throw new SignInError("NO_CHAIN", "Your wallet has no network selected.");
          try {
            const next = await signInWallet({
              apiUrl: appConfig.apiUrl,
              loginToken: login.loginToken,
              address,
              chainId,
              signMessage: (message) => signMessageAsync({ message }),
            });
            sessionStore.save(next);
            setLogin(undefined);
            setNetworkConfirmed(false);
            // `onboarding` stays set: the policy step comes next.
          } catch (caught) {
            // The password step's token is single-use and short-lived: start again from the account step.
            if (caught instanceof SignInError && caught.code !== "CHAIN_NOT_ALLOWED" && !caught.code.startsWith("http_")) {
              setRestartReason(`${caught.message} Sign in again to continue.`);
              setLogin(undefined);
              setNetworkConfirmed(false);
            }
            throw caught;
          }
        }}
      />
    );
  }

  // Signed in, but the wallet disconnected or moved to an unsupported network.
  if (!isConnected || !address) {
    if (!visible) return null;
    return (
      <Gate title="Reconnect your wallet" subtitle="Your session is still active. Connect the wallet you signed in with.">
        {connectorTiles}
        {connect.error && <p className="notice warn">The wallet did not connect. Try again, and approve the request in your wallet.</p>}
      </Gate>
    );
  }
  if (!chainSupported) {
    if (!visible) return null;
    return <NetworkStep address={address} chainId={chainId} supported={false} switchChain={switchChain} />;
  }

  return (
    <ChatSession
      key={session.token}
      visible={visible}
      backend={backend}
      previews={previews}
      reviewOpen={(chatId) => !!tickets[chatId] && !tickets[chatId]!.final}
      ticketCard={(chatId) => tickets[chatId]
        ? <ExecutionPanel key={tickets[chatId]!.id} variant="card" api={execution.api} client={execution.client!} ticketId={tickets[chatId]!.id}
            onFinal={() => setTickets((previous) => previous[chatId] && !previous[chatId]!.final
              ? { ...previous, [chatId]: { ...previous[chatId]!, final: true } } : previous)} />
        : undefined}
      onPromptStart={(chatId) => {
        clearPreview(chatId);
        setTickets((previous) => {
          if (!previous[chatId]?.final) return previous;
          const { [chatId]: _done, ...rest } = previous;
          return rest;
        });
      }}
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

function ChatSession({ backend, visible, account, previews, ticketCard, reviewOpen, onPromptStart, token }: { backend: ChatBackend; visible: boolean; account: ReactNode; previews: ReviewedPreviews; ticketCard: (chatId: string) => ReactNode; reviewOpen: (chatId: string) => boolean; onPromptStart: (chatId: string) => void; token: string }) {
  const chat = useChatSession(backend, visible, onPromptStart);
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
      busy: chat.loading || chat.deleting || chat.creatingChat || chat.runningChatIds.length > 0,
      newChatDisabled: chat.loading || chat.deleting || chat.creatingChat,
      runningChatIds: chat.runningChatIds,
      advancedMode,
    });
  }, [chat.loading, chat.conversations, chat.current, chat.deleting, chat.creatingChat, chat.runningChatIds, advancedMode]);
  const preview = chat.current ? previews[chat.current] : undefined;
  return visible ? <ChatView
    chat={chat}
    account={account}
    token={token}
    ticketCard={chat.current ? ticketCard(chat.current) : undefined}
    reviewOpen={chat.current ? reviewOpen(chat.current) : false}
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

function short(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function signInMessage(caught: unknown) {
  if (caught instanceof SignInError) return caught.message;
  return (caught as { name?: string })?.name === "UserRejectedRequestError"
    ? "You declined the signature in your wallet."
    : "Sign-in failed. Is the API running?";
}

/** Step 1: the account. Username and password only; no wallet is touched yet (unless resetting password via SIWE). */
function AccountStep({ notice, onDone }: { notice?: string; onDone: (login: AccountLogin) => Promise<void> | void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [createAccount, setCreateAccount] = useState(false);
  const [forgotPassword, setForgotPassword] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const { address, chainId, isConnected } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const { signMessageAsync } = useSignMessage();
  const [pendingConnector, setPendingConnector] = useState<string>();

  async function submit() {
    setWorking(true);
    setError(undefined);
    setInfo(undefined);
    try {
      if (forgotPassword) {
        if (password !== confirmPassword) {
          setError("Passwords do not match.");
          setWorking(false);
          return;
        }
        if (!isConnected || !address || chainId === undefined) {
          setError("Connect your linked wallet first.");
          setWorking(false);
          return;
        }
        await resetPasswordWithWallet({
          apiUrl: appConfig.apiUrl,
          username,
          newPassword: password,
          address,
          chainId,
          signMessage: (message) => signMessageAsync({ message }),
        });
        setForgotPassword(false);
        setPassword("");
        setConfirmPassword("");
        setInfo("Password updated. Sign in with your new password.");
        setWorking(false);
        return;
      }
      await onDone(await logInAccount({ apiUrl: appConfig.apiUrl, username, password, createAccount }));
    } catch (caught) {
      setError(signInMessage(caught));
      setWorking(false);
    }
  }

  return (
    <Gate step={1} title={forgotPassword ? "Reset your password" : "Your Ethereum AI Wallet Assistant"}
      subtitle={forgotPassword
        ? "Verify ownership with a wallet already linked to your account."
        : "Send, swap and check your wallet by chatting. Sign in to your account first, then link a wallet."}>
      {!forgotPassword && (
        <ul className="onboarding-features">
          <li><ShieldCheck size={18} /><span><strong>You approve every transaction</strong><small>Each one waits for your signature in your wallet.</small></span></li>
        </ul>
      )}
      <form className="onboarding-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {!forgotPassword && (
          <div className="onboarding-segment" role="tablist" aria-label="Account">
            <button type="button" role="tab" aria-selected={!createAccount} className={!createAccount ? "active" : ""}
              disabled={working} onClick={() => { setCreateAccount(false); setError(undefined); }}>Sign in</button>
            <button type="button" role="tab" aria-selected={createAccount} className={createAccount ? "active" : ""}
              disabled={working} onClick={() => { setCreateAccount(true); setError(undefined); }}>Create account</button>
          </div>
        )}
        <label>
          Username
          <input value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} required />
        </label>
        <label>
          {forgotPassword ? "New password" : "Password"}
          <input type="password" value={password} autoComplete={createAccount || forgotPassword ? "new-password" : "current-password"}
            onChange={(e) => setPassword(e.target.value)} required minLength={createAccount || forgotPassword ? 8 : undefined} />
        </label>
        {forgotPassword && (
          <>
            <label>
              Confirm new password
              <input type="password" value={confirmPassword} autoComplete="new-password"
                onChange={(e) => setConfirmPassword(e.target.value)} required minLength={8} />
            </label>
            {(!isConnected || !address || chainId === undefined) ? (
              <div className="onboarding-wallet-connect">
                <p className="muted">Connect a wallet linked to this account:</p>
                <ConnectorList
                  connectors={connectors}
                  pendingUid={pendingConnector}
                  onConnect={(connector) => {
                    setPendingConnector(connector.uid);
                    setError(undefined);
                    void connect.mutateAsync({ connector }).catch(() => {
                      setError("Could not connect wallet.");
                    }).finally(() => setPendingConnector(undefined));
                  }}
                />
              </div>
            ) : (
              <p className="notice">Connected wallet: <span className="mono">{short(address)}</span></p>
            )}
          </>
        )}
        {(error ?? info ?? notice) && <p className={`notice${error ? " warn" : ""}`} role="alert">{error ?? info ?? notice}</p>}
        <div className="onboarding-actions">
          <button type="submit" className="primary"
            disabled={working || !username.trim() || !password || (forgotPassword && (!confirmPassword || !isConnected || !address || chainId === undefined))}>
            {working
              ? (forgotPassword ? "Waiting for wallet…" : "Checking…")
              : forgotPassword
                ? "Sign with wallet & reset"
                : createAccount ? "Create account" : "Continue"}
          </button>
          {!createAccount && (
            <button type="button" className="text-button" disabled={working} onClick={() => {
              setForgotPassword(!forgotPassword);
              setPassword("");
              setConfirmPassword("");
              setError(undefined);
              setInfo(undefined);
            }}>
              {forgotPassword ? "Back to sign in" : "Forgot password?"}
            </button>
          )}
        </div>
      </form>
      <p className="onboarding-trust">
        <span className="pulse-dot" aria-hidden /> Non-custodial · You approve every transaction
      </p>
    </Gate>
  );
}

function ConnectorList({ connectors, pendingUid, onConnect }: {
  connectors: ReturnType<typeof useConnectors>;
  /** uid of the connector waiting on the wallet; "" when unknown; undefined when idle. */
  pendingUid?: string;
  onConnect: (connector: ReturnType<typeof useConnectors>[number]) => void;
}) {
  return (
    <div className="connector-list">
      {connectors.map((connector) => {
        const waiting = pendingUid === connector.uid;
        return (
          <button key={connector.uid} type="button" className="connector-tile" disabled={pendingUid !== undefined}
            onClick={() => onConnect(connector)}>
            <span className="connector-icon" aria-hidden>
              {connector.icon ? <img src={connector.icon} alt="" /> : <Wallet size={18} />}
            </span>
            <span className="connector-name">
              <strong>{connector.name}</strong>
              <small>{connector.type === "injected" ? "Browser extension" : connector.type}</small>
            </span>
            <small className="connector-status">{waiting ? "Waiting for wallet…" : "Connect"}</small>
            <ChevronRight size={16} aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

function NetworkStep({ step, address, chainId, supported, switchChain, onBack, onContinue }: {
  step?: number;
  address: string;
  chainId?: number;
  supported: boolean;
  switchChain: ReturnType<typeof useSwitchChain>;
  onBack?: () => void;
  onContinue?: () => void;
}) {
  return (
    <Gate step={step} onBack={onBack} title={supported ? "Confirm your network" : "Switch network"}
      subtitle={supported
        ? "Transactions will be simulated and sent on this network. You can switch now or later from the sidebar."
        : "This network isn't available here yet. Pick one of the networks below and approve the switch in your wallet."}>
      <p className="wallet-pill mono"><span className="pulse-dot" /> <span className="onboarding-address">{short(address)}</span></p>
      <FeatureCard icon={<SquareTerminal size={20} />} tone="sim" title="Private Anvil Simulations" badge="Anvil RPC"
        text="Transactions simulated against forked state before signing." />
      {switchChain.error && <p className="notice warn">Your wallet could not switch networks. Try again in the wallet.</p>}
      <div className="connector-list">
        {appConfig.chains.map((chain) => {
          const current = chain.id === chainId;
          return (
            <button key={chain.id} type="button" className={`connector-tile ${current ? "current" : ""}`}
              disabled={switchChain.isPending || current} aria-pressed={current}
              onClick={() => switchChain.mutate({ chainId: chain.id })}>
              <span className="connector-icon" aria-hidden><EthMark className="connector-mark" /></span>
              <span className="connector-name"><strong>{chain.name}</strong><small className="mono">Chain {chain.id}</small></span>
              {current ? <Check size={16} aria-label="Current network" /> : <ChevronRight size={16} aria-hidden />}
            </button>
          );
        })}
      </div>
      <OtherChain chainId={chainId} disabled={switchChain.isPending}
        onSwitch={(id) => switchChain.mutate({ chainId: id })} />
      {switchChain.isPending && <p className="muted">Waiting for your wallet…</p>}
      {supported && onContinue && (
        <div className="onboarding-actions">
          <button type="button" className="primary" disabled={switchChain.isPending} onClick={onContinue}>Continue</button>
        </div>
      )}
    </Gate>
  );
}

/** "Other": type a chain ID instead of picking from the list. Only chains this server is configured for can be used. */
function OtherChain({ chainId, disabled, onSwitch }: { chainId?: number; disabled: boolean; onSwitch: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();
  if (!open) {
    return (
      <button type="button" className="connector-tile other-chain-toggle" onClick={() => setOpen(true)}>
        <span className="connector-icon" aria-hidden><Plus size={16} /></span>
        <span className="connector-name"><strong>Other network</strong><small>Enter a chain ID{chainId !== undefined ? ` · wallet is on ${chainId}` : ""}</small></span>
      </button>
    );
  }
  return (
    <form className="other-chain" onSubmit={(event) => {
      event.preventDefault();
      const id = Number(value.trim());
      if (!Number.isInteger(id) || id <= 0) { setError("Enter a chain ID as a whole number, like 11155111."); return; }
      if (!appConfig.chains.some((chain) => chain.id === id)) {
        setError(`Chain ${id} is not enabled on this server. Available: ${appConfig.chains.map((chain) => `${chain.name} (${chain.id})`).join(", ")}.`);
        return;
      }
      setError(undefined);
      onSwitch(id);
    }}>
      <label>
        Chain ID
        <span className="other-chain-row">
          <input autoFocus inputMode="numeric" className="mono" placeholder="e.g. 11155111" value={value}
            onChange={(event) => setValue(event.target.value.replace(/[^0-9]/g, ""))} />
          <button type="submit" className="primary" disabled={disabled || !value}>Switch</button>
          <button type="button" className="text-button" onClick={() => { setOpen(false); setError(undefined); }}>Cancel</button>
        </span>
      </label>
      {error && <p className="notice warn" role="alert">{error}</p>}
    </form>
  );
}

function FeatureCard({ icon, tone, title, text, badge }: { icon: ReactNode; tone: "policy" | "sim"; title: string; text: string; badge: string }) {
  return (
    <div className={`feature-card ${tone}`}>
      <span className="feature-card-icon" aria-hidden>{icon}</span>
      <span className="feature-card-body">
        <span className="feature-card-head"><strong>{title}</strong><span className="feature-card-badge mono">{badge}</span></span>
        <small>{text}</small>
      </span>
    </div>
  );
}

/** Last step: the connected wallet signs a gasless message that links it to the account. */
function SignStep({ username, address, chainName, linked, hasOtherWallets, onBack, onChangeWallet, onSign }: {
  username: string;
  address: string;
  chainName?: string;
  linked: boolean;
  hasOtherWallets: boolean;
  onBack: () => void;
  onChangeWallet: () => void;
  onSign: () => Promise<void>;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <Gate step={4} onBack={onBack} title="Sign with your wallet"
      subtitle="Prove you own this wallet. It sends nothing and costs no gas.">
      <dl className="onboarding-summary">
        <div><dt>Account</dt><dd className="onboarding-user">{username}</dd></div>
        <div><dt>Wallet</dt><dd className="mono onboarding-address">{short(address)}</dd></div>
        <div><dt>Network</dt><dd>{chainName ?? "Unknown"}</dd></div>
      </dl>
      <p className="onboarding-note">
        {linked
          ? "This wallet is already linked to your account."
          : hasOtherWallets
            ? "This wallet is new to your account. Signing links it alongside your other wallets."
            : "Signing links this wallet to your account."}
      </p>
      {error && <p className="notice warn" role="alert">{error}</p>}
      <div className="onboarding-actions">
        <button type="button" className="primary" disabled={working} onClick={async () => {
          setWorking(true);
          setError(undefined);
          try {
            await onSign();
          } catch (caught) {
            setError(signInMessage(caught));
            setWorking(false);
          }
        }}>
          <Signature size={16} /> {working ? "Waiting for your wallet…" : "Sign and continue"}
        </button>
        <button type="button" className="text-button" disabled={working} onClick={onChangeWallet}>Use a different wallet</button>
      </div>
    </Gate>
  );
}

/** Step 5: offer to set transfer limits now (Settings → Permissions) or skip straight to the chat. */
function PolicyStep({ onSetUp, onSkip }: { onSetUp: () => void; onSkip: () => void }) {
  return (
    <Gate step={5} title="Set your safety limits?"
      subtitle="You're signed in. Limits cap what the assistant can send for you. You can set them now or any time later in Settings.">
      <FeatureCard icon={<ShieldCheck size={20} />} tone="policy" title="Transfer policies" badge="Policy"
        text="Per-transfer and daily limits, a gas cap, allowed networks and blocked recipients." />
      <FeatureCard icon={<Signature size={20} />} tone="sim" title="Autopay (optional)" badge="Off"
        text="Pay allowlisted recipients from your own vault contract without a prompt each time. Your wallet sets the on-chain limits and can revoke them any time." />
      <p className="onboarding-note">Until you set limits, the defaults apply and every transaction still waits for your signature.</p>
      <div className="onboarding-actions">
        <button type="button" className="primary" onClick={onSetUp}><ShieldCheck size={16} /> Set up policy</button>
        <button type="button" className="text-button" onClick={onSkip}>Skip for now</button>
      </div>
    </Gate>
  );
}

const STEPS = ["Account", "Wallet", "Network", "Sign", "Limits"];

function Gate({ title, subtitle, step, onBack, children }: {
  title: string;
  subtitle?: ReactNode;
  step?: number;
  onBack?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <div className="onboarding-glow" aria-hidden />
        {(step !== undefined || onBack) && (
          <div className="onboarding-top">
            {onBack ? (
              <button type="button" className="onboarding-back" onClick={onBack}><ArrowLeft size={15} /> Back</button>
            ) : <span />}
            {step !== undefined && (
              <div className="onboarding-progress" aria-label={`Step ${step} of ${STEPS.length}: ${STEPS[step - 1]}`}>
                <small>Step {step} of {STEPS.length} · {STEPS[step - 1]}</small>
                <div>
                  {STEPS.map((name, index) => <span key={name} className={index < step ? "done" : ""} />)}
                </div>
              </div>
            )}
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
