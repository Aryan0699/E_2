import { FilePlus2, Rocket, ShieldCheck } from "lucide-react";

export type ContractAction = "generate" | "analyze" | "deploy";

const OPTIONS: { id: ContractAction; title: string; text: string; Icon: typeof Rocket }[] = [
  { id: "generate", title: "Generate a smart contract", text: "Describe it in plain words. We build, test and simulate it, then ask if you want to deploy.", Icon: FilePlus2 },
  { id: "analyze", title: "Analyze a smart contract", text: "Paste code for a security check, then tell us what it should do and we check it matches.", Icon: ShieldCheck },
  { id: "deploy", title: "Deploy a smart contract", text: "Paste your own code: security checks and a summary first, then deploy with your approval.", Icon: Rocket },
];

/** Smart Contract Mode's start screen: "What do you want to do today?" */
export function ContractModeHome({ onPick }: { onPick: (action: ContractAction) => void }) {
  return (
    <div className="empty-chat-state">
      <h2>What do you want to do today?</h2>
      <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", width: "100%", maxWidth: 760 }}>
        {OPTIONS.map(({ id, title, text, Icon }) => (
          <button key={id} type="button" className="panel" onClick={() => onPick(id)} style={{ textAlign: "left", cursor: "pointer", padding: 16 }}>
            <Icon size={22} />
            <strong style={{ display: "block", margin: "8px 0 4px" }}>{title}</strong>
            <span className="muted" style={{ fontSize: 13 }}>{text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
