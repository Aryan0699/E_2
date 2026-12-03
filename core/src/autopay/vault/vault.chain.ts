// vault.chain.ts
// Read-only access to a user's AutopayVault on its chain: recognise a genuine vault, read its hard policy, and ask the
// contract itself (eth_call from the executor, no gas, nothing sent) whether a payment would go through. Never signs.

import { createPublicClient, http, isAddressEqual, keccak256, type Address, type Hex, type PublicClient } from 'viem';
import type { HardPolicy } from '../autopay.policy.js';
import { vaultArtifact } from './vault.artifact.js';
import { encodeExecute, vaultRevertCode, type VaultTransfer } from './vault.calls.js';

export type VaultChainClient = Pick<PublicClient, 'getCode' | 'readContract' | 'call' | 'getBlock' | 'getBalance' | 'getChainId' | 'getTransactionReceipt' | 'getContractEvents' | 'getGasPrice'>;

export type Recognition =
  | { readonly ok: true; readonly policy: HardPolicy }
  | { readonly ok: false; readonly reason: 'no_code' | 'not_autopay_vault' | 'owner_mismatch' | 'executor_mismatch' | 'wrong_chain' | 'rpc_error' };

interface PolicyTuple {
  owner: Address; executor: Address; active: boolean; expiry: bigint; minInterval: bigint; recipients: readonly Address[];
  tokens: readonly { token: Address; maxPerTx: bigint; periodLimit: bigint; periodDuration: bigint; periodStart: bigint; spentInPeriod: bigint; balance: bigint }[];
}

export class VaultChain {
  readonly #clientFor: (chainId: number) => VaultChainClient;

  constructor(options: {
    readonly rpcUrls: Readonly<Record<number, string>>;
    readonly rpcTimeoutMs: number;
    readonly clientFor?: (chainId: number) => VaultChainClient;
  }) {
    const clients = new Map<number, VaultChainClient>();
    this.#clientFor = options.clientFor ?? ((chainId) => {
      const url = options.rpcUrls[chainId];
      if (!url) throw Object.assign(new Error('no_rpc_for_chain'), { code: 'no_rpc_for_chain' });
      let client = clients.get(chainId);
      if (!client) {
        client = createPublicClient({ transport: http(url, { timeout: options.rpcTimeoutMs, retryCount: 1 }) });
        clients.set(chainId, client);
      }
      return client;
    });
  }

  hasRpc(chainId: number): boolean {
    try { this.#clientFor(chainId); return true; } catch { return false; }
  }

  /** Chain time (unix seconds) of the latest block: the clock the contract checks against. */
  async nowSec(chainId: number): Promise<number> {
    return Number((await this.#clientFor(chainId).getBlock({ blockTag: 'latest' })).timestamp);
  }

  async readPolicy(chainId: number, vault: Address): Promise<HardPolicy> {
    const p = (await this.#clientFor(chainId).readContract({ address: vault, abi: vaultArtifact().abi, functionName: 'policy' })) as PolicyTuple;
    return {
      owner: p.owner.toLowerCase(),
      executor: p.executor.toLowerCase(),
      active: p.active,
      expiry: Number(p.expiry),
      minInterval: Number(p.minInterval),
      recipients: p.recipients.map((r) => r.toLowerCase()),
      tokens: p.tokens.map((t) => ({
        token: t.token.toLowerCase(),
        maxPerTx: t.maxPerTx,
        periodLimit: t.periodLimit,
        periodDuration: Number(t.periodDuration),
        periodStart: Number(t.periodStart),
        spentInPeriod: t.spentInPeriod,
        balance: t.balance,
      })),
    };
  }

  /**
   * Is this address a genuine AutopayVault (canonical runtime code), owned by `owner`, with `executor` as its executor?
   * The code-hash check means a look-alike contract with a hidden backdoor is refused.
   */
  async recognize(chainId: number, vault: Address, owner: Address, executor?: Address): Promise<Recognition> {
    try {
      const client = this.#clientFor(chainId);
      if (await client.getChainId() !== chainId) return { ok: false, reason: 'wrong_chain' };
      const code = await client.getCode({ address: vault });
      if (!code || code === '0x') return { ok: false, reason: 'no_code' };
      if (keccak256(code) !== vaultArtifact().runtimeCodeHash) return { ok: false, reason: 'not_autopay_vault' };
      const policy = await this.readPolicy(chainId, vault);
      if (!isAddressEqual(policy.owner as Address, owner)) return { ok: false, reason: 'owner_mismatch' };
      if (executor && !isAddressEqual(policy.executor as Address, executor)) return { ok: false, reason: 'executor_mismatch' };
      return { ok: true, policy };
    } catch {
      return { ok: false, reason: 'rpc_error' };
    }
  }

  async lastPaid(chainId: number, vault: Address, recipients: readonly string[]): Promise<Map<string, number>> {
    const client = this.#clientFor(chainId);
    const out = new Map<string, number>();
    for (const r of new Set(recipients.map((x) => x.toLowerCase()))) {
      const t = await client.readContract({ address: vault, abi: vaultArtifact().abi, functionName: 'lastPaid', args: [r as Address] });
      out.set(r, Number(t as bigint));
    }
    return out;
  }

  /**
   * THE hard check: asks the vault contract, as the executor, whether this exact payment would succeed right now.
   * eth_call: nothing is signed or sent, no gas is spent. Returns a reason code, or undefined when it would succeed.
   */
  async checkExecute(chainId: number, vault: Address, executor: Address, transfer: VaultTransfer, ticketRef: Hex): Promise<string | undefined> {
    try {
      await this.#clientFor(chainId).call({ account: executor, to: vault, data: encodeExecute(transfer, ticketRef) });
      return undefined;
    } catch (error) {
      return vaultRevertCode(error) ?? 'vault_check_unavailable';
    }
  }

  /** ETH the executor needs to send one payment now (current gas price × a generous gas limit for executeAutopay). */
  async minExecutorGas(chainId: number): Promise<bigint> {
    return (await this.#clientFor(chainId).getGasPrice()) * 200_000n;
  }

  async balance(chainId: number, address: Address): Promise<bigint> {
    return this.#clientFor(chainId).getBalance({ address });
  }

  /** The vault's on-chain history (policy changes, deposits, payments, revocation), newest first. */
  async events(chainId: number, vault: Address, deployTxHash: Hex | null, maxBlocks = 50_000n): Promise<VaultEvent[]> {
    const client = this.#clientFor(chainId);
    let fromBlock: bigint;
    const latest = (await client.getBlock({ blockTag: 'latest' })).number;
    if (deployTxHash) {
      const receipt = await client.getTransactionReceipt({ hash: deployTxHash }).catch(() => undefined);
      fromBlock = receipt?.blockNumber ?? (latest > maxBlocks ? latest - maxBlocks : 0n);
    } else {
      fromBlock = latest > maxBlocks ? latest - maxBlocks : 0n;
    }
    const logs = await client.getContractEvents({ address: vault, abi: vaultArtifact().abi, fromBlock, toBlock: 'latest' });
    return logs.map((log) => ({
      event: log.eventName ?? 'unknown',
      args: Object.fromEntries(Object.entries((log.args ?? {}) as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])),
      blockNumber: log.blockNumber?.toString() ?? null,
      txHash: log.transactionHash ?? null,
      logIndex: log.logIndex ?? null,
    })).reverse();
  }
}

export interface VaultEvent {
  readonly event: string;
  readonly args: Record<string, unknown>;
  readonly blockNumber: string | null;
  readonly txHash: string | null;
  readonly logIndex: number | null;
}
