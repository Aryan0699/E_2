import { useEffect, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { formatUnits } from 'viem';
import { CopyButton } from '../../components/common/UI';
import { appConfig } from '../../config/env';
import { heroFor } from './ExecutionPanel';
import { reasonText } from './labels';
import { compactAmount, describeRequest, shortAddress, type RequestDescription } from './transaction';
import type { SimulationSummary } from './types';

interface Preview {
  chainId: number | null;
  account: { address: string } | null;
  status: string;
  reasonCode: string | null;
  warnings: string[];
  simulation: SimulationSummary | null;
  exclusions: { stepIndex: number; reasonCode: string }[];
  items: { position: number; to: string; value: string; data: string; kind: string; dependsOn?: number[] }[];
}

/** One line for a prepared step ("Send 0.001 ETH to 0xab58…ec9b"). Also used by Activity's Prepared list. */
export function describeStep(description: RequestDescription): string {
  switch (description.kind) {
    case 'token_swap': return `Swap ${description.amount} ${description.inputSymbol ?? description.tokenIn} for at least ${description.minimumOutput} ${description.outputSymbol ?? description.tokenOut}`;
    case 'token_approval': return `Set allowance of ${description.amount} for ${shortAddress(description.spender)}`;
    case 'token_transfer_from': return `Transfer ${description.amount} from ${shortAddress(description.from)} to ${shortAddress(description.to)}`;
    case 'weth_deposit': return `Wrap ${description.amount} into WETH`;
    case 'weth_withdraw': return `Unwrap ${description.amount} into ETH`;
    case 'token_transfer': return `Send ${description.amount} ${description.symbol ?? 'token'} to ${shortAddress(description.to)}`;
    case 'native_transfer': return `Send ${description.amount} to ${shortAddress(description.to)}`;
    case 'contract_call': return `Contract call to ${shortAddress(description.to)}, value ${description.amount}`;
    case 'contract_deploy': return `Deploy a new contract at ${shortAddress(description.creates)}${description.amount !== '0 ETH' ? `, value ${description.amount}` : ''}`;
  }
}

const eth = (wei: string) => compactAmount(`${formatUnits(BigInt(wei), 18)} ETH`);

/**
 * A prepared-only (dry-run) result, laid out like the proposed-transaction card but with no actions.
 * Read-only: this component never creates tickets or invokes wallet actions.
 */
export function SimulationPreview({ simulationId, token }: { simulationId: string; token: string }) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState(false);
  useEffect(() => {
    setPreview(undefined);
    setError(false);
    const abort = new AbortController();
    void fetch(`${appConfig.apiUrl}/chat/simulations/${encodeURIComponent(simulationId)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: abort.signal,
    }).then(async (response) => { if (!response.ok) throw new Error('Preview unavailable'); return response.json() as Promise<Preview>; })
      .then(setPreview).catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  }, [simulationId, token]);
  if (error) return <p className="notice warn">The prepared transaction could not be loaded.</p>;
  if (!preview) return <p className="notice">Loading prepared transaction…</p>;

  const network = appConfig.chains.find((chain) => chain.id === preview.chainId)?.name ?? `Network ${preview.chainId ?? '?'}`;
  const steps = preview.items.map((item) => {
    const excluded = preview.exclusions.find((entry) => entry.stepIndex === item.position);
    const executable = preview.simulation?.originalOutcomes?.find((outcome) => outcome.step === item.position)?.executableStep ?? item.position;
    const description = describeRequest({ stepIndex: executable, chainId: preview.chainId ?? 0, from: preview.account?.address ?? '', to: item.to, value: item.value, data: item.data }, excluded ? null : preview.simulation);
    return { item, excluded, description };
  });
  const hero = heroFor(steps.length === 1 ? steps[0]!.description : undefined, steps.length, undefined);
  const total = preview.simulation?.total;

  return (
    <section className="panel tx-panel tx-panel-card prepared-card simulation-preview" style={{ maxWidth: '100%', overflowWrap: 'anywhere' }}>
      <header className="tx-card-header">
        <div className="tx-card-top">
          <span className="tx-card-icon prepared" aria-hidden><FlaskConical size={18} /></span>
          <div className="tx-card-heading">
            <h1>{steps.length === 1 ? 'Prepared transaction' : 'Prepared transactions'}</h1>
            <span className="badge badge-prepared">Simulation only</span>
          </div>
          <span className="tx-network-pill">{network}</span>
        </div>

        <div className="tx-hero">
          <span>{hero.verb === 'Sending' ? 'Would send' : hero.verb}</span>
          <strong>{hero.amount}</strong>
          {hero.to && <span>{hero.toLabel ?? 'To'} <code>{shortAddress(hero.to)}</code></span>}
        </div>

        <dl className="tx-rows">
          {preview.account && <div><dt>From</dt><dd><code>{shortAddress(preview.account.address)}</code></dd></div>}
          {hero.to && <div><dt>{hero.toRow ?? 'To'}</dt><dd><code>{shortAddress(hero.to)}</code> <CopyButton value={hero.to} label="Copy address" /></dd></div>}
          <div><dt>Network</dt><dd>{network}</dd></div>
        </dl>

        {total && (
          <dl className="tx-rows tx-totals">
            <div><dt>Estimated network fee</dt><dd>{eth(total.gasCost)}{total.maxGasCost !== total.gasCost && <small> · max {eth(total.maxGasCost)}</small>}</dd></div>
          </dl>
        )}
      </header>

      {preview.warnings.map((warning, index) => <p className="notice warn" key={index}>{warning}</p>)}
      {preview.reasonCode && <p className="notice warn">{reasonText(preview.reasonCode)}</p>}

      {steps.length > 1 && (
        <ol className="prepared-steps">
          {steps.map(({ item, excluded, description }) => (
            <li key={item.position}>
              <span>{describeStep(description)}</span>
              {excluded && <small className="warn">Excluded: {reasonText(excluded.reasonCode)}</small>}
              {!!item.dependsOn?.length && <small>After step {item.dependsOn.join(', ')}</small>}
            </li>
          ))}
        </ol>
      )}
      {steps.length === 1 && steps[0]!.excluded && <p className="notice warn">Excluded: {reasonText(steps[0]!.excluded.reasonCode)}</p>}

      {steps.some(({ item }) => item.data !== '0x') && (
        <details className="prepared-calldata">
          <summary>Call data</summary>
          {steps.filter(({ item }) => item.data !== '0x').map(({ item }) => <code key={item.position} className="wrap" style={{ display: 'block', wordBreak: 'break-all', whiteSpace: 'pre-wrap', maxHeight: '12rem', overflow: 'auto' }}>{item.data}</code>)}
        </details>
      )}

      <p className="tx-note prepared-note">Nothing was proposed or sent, and no wallet request was opened. Ask the assistant to send it when you're ready.</p>
    </section>
  );
}
