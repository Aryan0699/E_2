import { useCallback } from "react";
import { formatEther } from "viem";
import { useResource } from "../hooks/useResource";
import { policyService, type AcrossWalletLimits, type AssetLimit, type WalletPolicy } from "../services/policyService";
import { Empty, ErrorState, Loading, shortAddress } from "../components/common/UI";
import { RequireSession } from "../features/auth/RequireSession";

/** The limits the policy engine checks every proposed transaction against (read from /policy). */
export function PermissionsPage() {
  return (
    <RequireSession page="Permissions">
      <Permissions />
    </RequireSession>
  );
}

function Permissions() {
  const load = useCallback(async () => {
    const [policy, across] = await Promise.all([policyService.get(), policyService.acrossWallets()]);
    return { policy, across };
  }, []);
  const { data, error, loading, reload } = useResource(load);
  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  const { policy, across } = data ?? { policy: null, across: null };

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Permissions</h1>
          <p>What the assistant may propose for this wallet. Every proposal is checked against these limits.</p>
        </div>
        <button onClick={reload}>Refresh</button>
      </div>
      {policy ? <PolicyView policy={policy} /> : <Empty>No policy saved for this wallet yet.</Empty>}
      {across && <AcrossWalletsView limits={across} />}
    </>
  );
}

function PolicyView({ policy }: { policy: WalletPolicy }) {
  return (
    <section className="card">
      <h2>This wallet</h2>
      <Row label="Allowed operations" value={policy.supportedOperations.join(", ") || "none"} />
      <Row label="Allowed chains" value={policy.allowedChains.join(", ") || "none"} />
      <Limits label="Per transaction" limits={policy.maximumTransactionAmounts} />
      {policy.maximumPromptAmounts && <Limits label="Per request" limits={policy.maximumPromptAmounts} />}
      <Limits label="Per day" limits={policy.dailySpendingLimits} />
      {policy.monthlySpendingLimits && <Limits label="Per month" limits={policy.monthlySpendingLimits} />}
      <Limits label="Max gas cost" limits={policy.maximumGasCosts.map((g) => ({ ...g, asset: "native" }))} />
    </section>
  );
}

function AcrossWalletsView({ limits }: { limits: AcrossWalletLimits }) {
  return (
    <section className="card">
      <h2>All your wallets together</h2>
      <Limits label="Per day" limits={limits.dailyTransLimitAcrossWallets} />
      <Limits label="Per month" limits={limits.monthlyTransLimitAcrossWallets} />
    </section>
  );
}

function Limits({ label, limits }: { label: string; limits: readonly AssetLimit[] }) {
  return <Row label={label} value={limits.length === 0 ? "no limit set" : limits.map(formatLimit).join(" · ")} />;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="wallet-field">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

/** Native amounts are wei: shown in ETH. Token amounts are the token's base units, shown as stored. */
function formatLimit(limit: AssetLimit): string {
  const amount = limit.asset === "native" ? `${ether(limit.amount)} ETH` : `${limit.amount} units of ${shortAddress(limit.asset)}`;
  return `${amount} (chain ${limit.chainId})`;
}

function ether(wei: string): string {
  try {
    return formatEther(BigInt(wei));
  } catch {
    return `${wei} wei`;
  }
}
