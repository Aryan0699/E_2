import { FilePlus2, Rocket, ShieldCheck } from "lucide-react";

export type ContractAction = "generate" | "analyze" | "deploy";

const OPTIONS: { id: ContractAction; title: string; text: string; Icon: typeof Rocket }[] = [
  { id: "generate", title: "Generate a smart contract", text: "Describe it in plain words. We build, test and simulate it, then ask if you want to deploy.", Icon: FilePlus2 },
  { id: "analyze", title: "Analyze a smart contract", text: "Paste code for a security check, then tell us what it should do and we check it matches.", Icon: ShieldCheck },
  { id: "deploy", title: "Deploy a smart contract", text: "Paste your own code: security checks and a summary first, then deploy with your approval.", Icon: Rocket },
];

/** Smart Contract Mode's start screen: "What do you want to do today?" */
export function ContractModeHome({ selected, onPick }: { selected?: ContractAction; onPick: (action: ContractAction) => void }) {
  return (
    <div className="empty-chat-state contract-home">
      <h2>What do you want to do today?</h2>
      <div className="contract-home-grid">
        {OPTIONS.map(({ id, title, text, Icon }) => (
          <button key={id} type="button" className={`contract-card${selected === id ? " selected" : ""}`}
            aria-pressed={selected === id} onClick={() => onPick(id)}>
            <span className="contract-card-icon" aria-hidden><Icon size={18} /></span>
            <strong>{title}</strong>
            <span className="muted">{text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
