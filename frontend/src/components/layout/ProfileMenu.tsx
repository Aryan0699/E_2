import { useEffect, useState } from "react";
import { ChevronDown, LogOut, Settings } from "lucide-react";
import { CopyButton } from "../common/UI";
import { request } from "../../services/apiClient";
import { useChatNav } from "../../features/chat/chatNav";
import { identicon, shortAddress } from "./Sidebar";

/** The sidebar's account button: who is signed in, Settings and sign out. Wallet switching is in WalletSwitcher. */
export function ProfileMenu({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { wallet } = useChatNav();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState<string>();
  useEffect(() => {
    if (!wallet) { setUsername(undefined); return; }
    void request<{ username?: string | null }>("/auth/me").then((me) => setUsername(me.username ?? undefined)).catch(() => undefined);
  }, [wallet?.address]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="profile" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button className="profile-trigger" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {wallet ? <span className="identicon" style={identicon(wallet.address)} aria-hidden /> : <span className="identicon empty" aria-hidden />}
        <span className="profile-text">
          <strong>{wallet ? username ?? shortAddress(wallet.address) : "Not signed in"}</strong>
          <small>{wallet ? "Account" : "Sign in from the chat screen"}</small>
        </span>
        <ChevronDown size={14} className={`profile-chevron ${open ? "open" : ""}`} />
      </button>
      {open && (
        <div className="popover-menu profile-popover" role="menu">
          {wallet ? (
            <>
              <div className="profile-section">
                <span className="profile-label">Signed-in wallet</span>
                <span className="profile-address mono">{wallet.address}<CopyButton value={wallet.address} /></span>
              </div>
              <hr />
              <button role="menuitem" onClick={() => { setOpen(false); onOpenSettings(); }}><Settings size={15} /> Settings</button>
              <button role="menuitem" className="danger" onClick={() => { setOpen(false); wallet.signOut(); }}><LogOut size={15} /> Sign out</button>
            </>
          ) : (
            <p className="profile-empty">Sign in to your account from the chat screen.</p>
          )}
        </div>
      )}
    </div>
  );
}
