import { useEffect, useState } from 'react';
import { formatUnits } from 'viem';
import { appConfig } from '../../config/env';
import { reasonText } from './labels';
import { describeRequest } from './transaction';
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

/** Read-only: this component never creates tickets or invokes wallet actions. */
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
  if (error) return <p className="notice warn">The reviewed simulation preview could not be loaded.</p>;
  if (!preview) return <p className="notice">Loading reviewed simulation…</p>;
  return <section className="panel">
    <h2>Reviewed simulation</h2>
    <p>Prepared only. No wallet request was opened.</p>
    {preview.warnings.map((warning, index) => <p className="notice warn" key={index}>{warning}</p>)}
    {preview.reasonCode && <p className="notice warn">{reasonText(preview.reasonCode)}</p>}
    <ol>{preview.items.map((item) => {
      const excluded = preview.exclusions.find((entry) => entry.stepIndex === item.position);
      const executable = preview.simulation?.originalOutcomes?.find((outcome) => outcome.step === item.position)?.executableStep ?? item.position;
      const description = describeRequest({ stepIndex: executable, chainId: preview.chainId ?? 0, from: preview.account?.address ?? '', to: item.to, value: item.value, data: item.data }, excluded ? null : preview.simulation);
      return <li key={item.position}>
        {description.kind === 'token_swap' ? <>Swap {description.amount} {description.inputSymbol ?? description.tokenIn} for at least {description.minimumOutput} {description.outputSymbol ?? description.tokenOut}</> : description.kind === 'token_approval' ? <>Set allowance of {description.amount} for {description.spender}</> : description.kind === 'token_transfer_from' ? <>Transfer {description.amount} from {description.from} to {description.to}</> : description.kind === 'weth_deposit' ? <>Wrap {description.amount} into WETH</> : description.kind === 'weth_withdraw' ? <>Unwrap {description.amount} into ETH</> : description.kind === 'token_transfer' ? <>Send {description.amount} {description.symbol ?? 'token'} to {description.to}</> : description.kind === 'native_transfer' ? <>Send {description.amount} to {description.to}</> : <>Contract call to {('to' in description ? description.to : 'spender' in description ? description.spender : '')}, value {description.amount}</>}
        {excluded && <p className="warn">Excluded: {reasonText(excluded.reasonCode)}</p>}
        {!!item.dependsOn?.length && <p>Requires confirmation of step {item.dependsOn.join(', ')} before signing.</p>}
        {item.data !== '0x' && <details><summary>Call data</summary><code className="wrap">{item.data}</code></details>}
      </li>;
    })}</ol>
    {preview.simulation && <p>Estimated gas: {formatUnits(BigInt(preview.simulation.total.gasCost), 18)} ETH; maximum estimate: {formatUnits(BigInt(preview.simulation.total.maxGasCost), 18)} ETH.</p>}
  </section>;
}
