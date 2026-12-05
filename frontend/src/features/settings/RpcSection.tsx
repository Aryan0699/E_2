import { useEffect, useId, useState, type FormEvent } from 'react';
import { Network, ShieldCheck } from 'lucide-react';
import { appConfig } from '../../config/env';
import { request } from '../../services/apiClient';

type RpcStatus = { chainId: number; configured: boolean };

export function RpcSection({ withUnlock }: { withUnlock: <T>(action: () => Promise<T>) => Promise<T> }) {
  const id = useId();
  const [chainId, setChainId] = useState(appConfig.chains[0]?.id ?? 11155111);
  const [status, setStatus] = useState<RpcStatus>();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = `/settings/api-keys/rpc/${chainId}`;
  useEffect(() => {
    let active = true;
    setStatus(undefined); setUrl(''); setError('');
    void request<RpcStatus>(path).then(value => { if (active) setStatus(value); })
      .catch(e => { if (active) setError((e as Error).message); });
    return () => { active = false; };
  }, [path]);
  async function update(event: FormEvent | null, remove = false) {
    event?.preventDefault(); setBusy(true); setError('');
    try {
      if (remove) {
        await withUnlock(() => request<void>(path, 'DELETE'));
        setStatus({ chainId, configured: false });
      } else setStatus(await withUnlock(() => request<RpcStatus>(path, 'PUT', { url })));
      setUrl('');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <form className="rpc-settings" aria-labelledby={`${id}-heading`} onSubmit={event => void update(event)}>
    <div className="rpc-settings-header">
      <div className="rpc-settings-intro">
        <h3 id={`${id}-heading`}><Network size={16} aria-hidden="true" />Chain RPC</h3>
        <p>Choose your endpoint for chain reads and deployment simulation, or keep the server default.</p>
      </div>
      <label className="field rpc-settings-network">
        <span>Network</span>
        <select value={chainId} disabled={busy} onChange={e => setChainId(Number(e.target.value))}>
          {appConfig.chains.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
    </div>
    <div className="rpc-settings-controls">
      <label className="field rpc-settings-field">
        <span>RPC URL</span>
        <input type="password" autoComplete="off" spellCheck={false} value={url} disabled={busy}
          onChange={e => setUrl(e.target.value)} placeholder="https://your-rpc-provider/…" aria-describedby={`${id}-privacy`} />
      </label>
      <button className="rpc-settings-save" type="submit" disabled={busy || !url.trim() || !status}>{busy ? 'Checking…' : 'Save RPC'}</button>
    </div>
    <div className="rpc-settings-footer">
      <div className="rpc-settings-status" role="status">
        <span className={`rpc-settings-state${status?.configured ? ' is-custom' : ''}`}>
          {status ? status.configured ? 'Custom endpoint saved' : 'Using server default' : 'Loading RPC settings…'}
        </span>
        <small>Your browser wallet keeps its own network settings.</small>
      </div>
      {status?.configured && <button type="button" disabled={busy} onClick={() => void update(null, true)}>Use default</button>}
    </div>
    <p className="rpc-settings-privacy" id={`${id}-privacy`}><ShieldCheck size={14} aria-hidden="true" />Stored encrypted on this server. Never sent to the AI.</p>
    {error && <p className="notice warn" role="alert">{error}</p>}
  </form>;
}
