import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Wallet } from "lucide-react";
import { useChatNav } from "../../features/chat/chatNav";
import { identicon, shortAddress } from "./Sidebar";

const GAP = 8;
const MENU_WIDTH = 280;

/**
 * The sidebar's wallet selector (where the Permissions link used to be): the signed-in wallet, and switching its
 * network or wallet provider. Account actions (Settings, Sign out) stay in the profile menu at the bottom.
 *
 * The menu is a ChatGPT-style flyout rendered into <body>: beside the sidebar on desktop, under the row on phones.
 * The sidebar clips its overflow, so a menu inside it would be cut off or painted under the chat list.
 */
export function WalletSwitcher() {
  const { wallet } = useChatNav();
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const beside = window.innerWidth > 760 && rect.right + GAP + MENU_WIDTH <= window.innerWidth - GAP;
      setStyle(beside
        ? { top: Math.max(GAP, rect.top), left: rect.right + GAP, width: MENU_WIDTH }
        : { top: rect.bottom + 4, left: rect.left, width: Math.max(rect.width, 240) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  // Close on a click outside the row and the menu, or on Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!wallet) return null;

  return (
    <div className="wallet-switcher">
      <button ref={trigger} className={`sidebar-row wallet-switcher-trigger ${open ? "active" : ""}`}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="identicon small" style={identicon(wallet.address)} aria-hidden />
        <span className="wallet-switcher-text">
          <span className="mono">{shortAddress(wallet.address)}</span>
          <small><span className="network-dot" aria-hidden /> {wallet.chainName ?? "Unknown network"}</small>
        </span>
        <ChevronRight size={15} className="wallet-switcher-chevron" />
      </button>
      {open && style && createPortal(
        <div ref={menu} className="wallet-flyout" role="menu" aria-label="Wallet and network" style={style}>
          <div className="wallet-flyout-label">Network</div>
          {wallet.networks.map((network) => {
            const current = network.id === wallet.chainId;
            return (
              <button key={network.id} role="menuitemradio" aria-checked={current}
                onClick={() => { if (!current) wallet.switchNetwork(network.id); setOpen(false); }}>
                <span className={`network-dot ${current ? "" : "off"}`} aria-hidden />
                <span className="wallet-flyout-name">{network.name}</span>
                {current ? <Check size={16} /> : <small className="mono">{network.id}</small>}
              </button>
            );
          })}
          <div className="wallet-flyout-divider" />
          <div className="wallet-flyout-label">Wallet</div>
          {wallet.providers.map((provider) => (
            <button key={provider.uid} role="menuitemradio" aria-checked={provider.active}
              onClick={() => { if (!provider.active) wallet.switchProvider(provider.uid); setOpen(false); }}>
              <Wallet size={16} className="wallet-flyout-icon" />
              <span className="wallet-flyout-name">
                {provider.name}
                {!provider.active && <small>{provider.status}</small>}
              </span>
              {provider.active && <Check size={16} />}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
