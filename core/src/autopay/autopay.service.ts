// autopay.service.ts
// What the signed-in user can do with Autopay v2 (HTTP routes, `user` actor only: the agent's token is refused).
// Configuration happens ONLY here, from the Autopay page; the chat/LLM has no path to any of it.
//
//   status        vault record + on-chain hard policy + local soft policy + executor gas
//   prepare       creates the local gas-only executor key and returns the vault deploy transaction for the user's
//                 wallet to sign (deploy + policy + ETH deposit in ONE transaction). Nothing is deployed by us.
//   confirm       checks on chain that the vault is genuine (code hash), owned by the user, with our executor → active
//   sync          re-reads the hard policy after the user's own on-chain update; clamps the soft policy into it
//   soft policy   0-gas local rules, accepted only when they stay inside the hard policy
//   pause/resume  local toggle (0 gas). The hard kill switch is `revoke`, signed by the user's wallet.

import { randomBytes } from 'node:crypto';
import { encodeDeployData, isAddress, zeroAddress, type Address, type Hex } from 'viem';

import { syncSoftPolicy, type EligibilityDeps } from './autopay.eligibility.js';
import type { AutopayKeystore } from './autopay.keystore.js';
import { softFromHard, subsetViolations, validateLocalUpdate, SoftPolicySchema, type HardPolicy, type SoftPolicy } from './autopay.policy.js';
import type { AutopayReport } from './autopay.report.js';
import type { AutopayRepository, AutopayVaultRow } from './autopay.repository.js';
import { vaultArtifact } from './vault/vault.artifact.js';
import type { VaultChain, VaultEvent } from './vault/vault.chain.js';

export type AutopayErrorCode =
  | 'chain_not_allowed'
  | 'no_rpc_for_chain'
  | 'invalid_input'
  | 'not_owner'
  | 'not_set_up'
  | 'not_pending'
  | 'vault_not_recognized'
  | 'vault_outdated'
  | 'deploy_not_found'
  | 'soft_policy_too_loose'
  | 'chain_unavailable'
  | 'not_found';

export class AutopayError extends Error {
  constructor(readonly code: AutopayErrorCode, readonly details?: readonly string[]) {
    super(code);
    this.name = 'AutopayError';
  }
}

export interface AutopayActor {
  readonly userId: string;
  /** The connected wallet: the only possible vault owner. */
  readonly address: Address;
}

export interface SetupInput {
  readonly chainId: number;
  /** Unix seconds. */
  readonly expiry: number;
  readonly minInterval: number;
  readonly recipients: readonly string[];
  readonly tokens: readonly { readonly token: string; readonly maxPerTx: string; readonly periodLimit: string; readonly periodDuration: number }[];
  /** Initial ETH deposit sent with the deploy transaction (wei). */
  readonly depositWei: string;
}

export interface AutopayStatus {
  readonly available: true;
  readonly chainId: number;
  readonly hasRpc: boolean;
  readonly state: 'none' | 'pending' | 'active';
  readonly vault: {
    readonly id: string;
    readonly vaultAddress: string | null;
    readonly ownerAddress: string;
    readonly executorAddress: string;
    readonly executorBalanceWei: string | null;
    /** ETH the executor needs for one payment at the current gas price. */
    readonly executorMinGasWei: string | null;
    readonly paused: boolean;
    readonly deployTxHash: string | null;
  } | null;
  /** Read from the contract; null when not active or the chain could not be read. */
  readonly hard: SerializedHardPolicy | null;
  readonly soft: SoftPolicy | null;
  /** Ready to pay now: active, not paused, not revoked or expired on chain, executor has gas. */
  readonly ready: boolean;
  /** Why not ready (a reason code), or null. */
  readonly notReady: string | null;
  /** Vaults the user owns on this chain that were removed from this device: can be restarted instead of redeployed. */
  readonly previousVaults: readonly string[];
  readonly chainError: string | null;
}

export type SerializedHardPolicy = Omit<HardPolicy, 'tokens'> & {
  readonly tokens: readonly {
    readonly token: string; readonly maxPerTx: string; readonly periodLimit: string; readonly periodDuration: number;
    readonly periodStart: number; readonly spentInPeriod: string; readonly remainingInPeriod: string; readonly balance: string;
  }[];
};

const DAY = 86_400;

export class AutopayService {
  readonly #keystore: AutopayKeystore;
  readonly #repo: AutopayRepository;
  readonly #chain: VaultChain;
  readonly #chainIds: readonly number[];
  readonly #now: () => number;

  constructor(deps: {
    readonly keystore: AutopayKeystore;
    readonly repository: AutopayRepository;
    readonly chain: VaultChain;
    /** Chains a user may set Autopay up on (AUTH_CHAIN_IDS). */
    readonly chainIds: readonly number[];
    readonly now?: () => number;
  }) {
    this.#keystore = deps.keystore;
    this.#repo = deps.repository;
    this.#chain = deps.chain;
    this.#chainIds = deps.chainIds;
    this.#now = deps.now ?? Date.now;
  }

  get #eligibility(): EligibilityDeps {
    return { chain: this.#chain, repository: this.#repo, now: this.#now };
  }

  async status(actor: AutopayActor, chainId: number): Promise<AutopayStatus> {
    this.#allowed(chainId);
    const vault = this.#repo.liveVault(actor.userId, chainId);
    const hasRpc = this.#chain.hasRpc(chainId);
    const previousVaults = await this.#restartable(actor, chainId);
    const empty = { available: true as const, chainId, hasRpc, hard: null, soft: null, ready: false, previousVaults, chainError: null };
    if (!vault) return { ...empty, state: 'none', vault: null, notReady: 'autopay_not_set_up' };
    let executorBalanceWei: string | null = null;
    let executorMinGasWei: string | null = null;
    let hard: SerializedHardPolicy | null = null;
    let soft: SoftPolicy | null = this.#repo.getSoftPolicy(vault.id) ?? null;
    let chainError: string | null = null;
    let notReady: string | null = vault.status === 'active' ? null : 'autopay_not_set_up';
    try {
      const [balance, need] = await Promise.all([this.#chain.balance(chainId, vault.executorAddress), this.#chain.minExecutorGas(chainId)]);
      executorBalanceWei = balance.toString();
      executorMinGasWei = need.toString();
      if (vault.status === 'active') {
        const synced = await syncSoftPolicy(this.#eligibility, vault);
        const nowSec = await this.#chain.nowSec(chainId);
        hard = serialize(synced.hard, nowSec);
        soft = synced.soft;
        notReady = synced.hard.executor !== vault.executorAddress || !synced.hard.active ? 'vault_revoked'
          : nowSec >= synced.hard.expiry ? 'vault_expired'
            : vault.paused ? 'autopay_paused'
              : balance < need ? 'autopay_executor_no_gas'
                : null;
      }
    } catch {
      chainError = 'chain_unavailable';
      notReady ??= 'autopay_chain_unavailable';
    }
    return {
      ...empty, state: vault.status === 'active' ? 'active' : 'pending',
      vault: publicVault(vault, executorBalanceWei, executorMinGasWei), hard, soft, ready: notReady === null, notReady, chainError,
    };
  }

  /**
   * Restart (or adopt) a vault the user already owns on this chain instead of deploying a new one: a fresh local
   * executor is created; the user's wallet then sets it on the vault (updatePolicy: executor + active, one
   * transaction) and `confirm({ vaultAddress })` verifies it. Any current record for this chain is removed first.
   */
  async prepareReuse(actor: AutopayActor, chainId: number, vaultAddress: Address): Promise<{ recordId: string; executorAddress: string }> {
    this.#allowed(chainId);
    if (!isAddress(vaultAddress)) throw new AutopayError('invalid_input', ['vault_address']);
    const recognized = await this.#chain.recognize(chainId, vaultAddress, actor.address);
    if (!recognized.ok && recognized.reason === 'not_autopay_vault') throw new AutopayError('vault_outdated');
    if (!recognized.ok) throw new AutopayError('vault_not_recognized', [recognized.reason]);
    const current = this.#repo.liveVault(actor.userId, chainId);
    if (current) {
      this.#repo.archiveVault(current.id, this.#now());
      this.#audit(actor.userId, current.id, 'setup', 'replaced_for_restart', current.vaultAddress ?? undefined);
    }
    const recordId = randomBytes(32).toString('hex');
    const executor = this.#keystore.createExecutor({ recordId, userId: actor.userId, chainId });
    if (recognized.policy.recipients.includes(executor.address)) throw new AutopayError('invalid_input', ['recipient_is_executor']);
    this.#repo.insertPendingVault({
      id: recordId, userId: actor.userId, chainId, ownerAddress: actor.address, executorAddress: executor.address, key: executor.key, now: this.#now(),
    });
    this.#audit(actor.userId, recordId, 'setup', 'executor_created_for_restart', vaultAddress.toLowerCase());
    return { recordId, executorAddress: executor.address };
  }

  /**
   * Step 1 of setup: a fresh local executor key, and the deploy transaction for the user's wallet. The vault is
   * deployed by the user (msg.sender = owner), never by this server.
   */
  prepare(actor: AutopayActor, input: SetupInput): { recordId: string; executorAddress: string; deploy: { data: Hex; value: string } } {
    this.#allowed(input.chainId);
    if (!this.#chain.hasRpc(input.chainId)) throw new AutopayError('no_rpc_for_chain');
    const existing = this.#repo.liveVault(actor.userId, input.chainId);
    if (existing?.status === 'active') throw new AutopayError('invalid_input', ['already_set_up']);
    const nowSec = Math.floor(this.#now() / 1000);
    const problems = setupProblems(input, nowSec, actor.address);
    if (problems.length) throw new AutopayError('invalid_input', problems);

    const recordId = randomBytes(32).toString('hex');
    const executor = this.#keystore.createExecutor({ recordId, userId: actor.userId, chainId: input.chainId });
    if (input.recipients.some((r) => r.toLowerCase() === executor.address)) throw new AutopayError('invalid_input', ['recipient_is_executor']);
    this.#repo.insertPendingVault({
      id: recordId, userId: actor.userId, chainId: input.chainId, ownerAddress: actor.address, executorAddress: executor.address,
      key: executor.key, now: this.#now(),
    });
    this.#audit(actor.userId, recordId, 'setup', 'executor_created', executor.address);
    const data = encodeDeployData({
      abi: vaultArtifact().abi,
      bytecode: vaultArtifact().bytecode,
      args: [
        executor.address,
        BigInt(input.expiry),
        BigInt(input.minInterval),
        input.recipients.map((r) => r.toLowerCase() as Address),
        input.tokens.map((t) => ({
          token: t.token.toLowerCase() as Address, maxPerTx: BigInt(t.maxPerTx), periodLimit: BigInt(t.periodLimit), periodDuration: BigInt(t.periodDuration),
        })),
      ],
    });
    return { recordId, executorAddress: executor.address, deploy: { data, value: input.depositWei } };
  }

  /**
   * Step 2 of setup: the user's wallet deployed the vault (txHash), or the user points at an existing vault they own
   * and already set this executor on (vaultAddress). Verified on chain before it is used.
   */
  async confirm(actor: AutopayActor, input: { chainId: number; txHash?: Hex; vaultAddress?: Address }): Promise<AutopayStatus> {
    this.#allowed(input.chainId);
    const pending = this.#repo.liveVault(actor.userId, input.chainId);
    if (!pending || pending.status !== 'pending') throw new AutopayError('not_pending');
    if (pending.ownerAddress !== actor.address.toLowerCase()) throw new AutopayError('not_owner');
    let address = input.vaultAddress;
    if (!address && input.txHash) {
      const receipt = await this.#keystore.receipt(input.chainId, input.txHash);
      if (!receipt || receipt.status !== 'success' || !receipt.contractAddress) throw new AutopayError('deploy_not_found');
      address = receipt.contractAddress;
    }
    if (!address || !isAddress(address)) throw new AutopayError('invalid_input', ['vault_address']);
    const recognized = await this.#chain.recognize(input.chainId, address, actor.address, pending.executorAddress);
    if (!recognized.ok) {
      this.#audit(actor.userId, pending.id, 'setup', `vault_rejected_${recognized.reason}`, address);
      throw new AutopayError('vault_not_recognized', [recognized.reason]);
    }
    const soft = softFromHard(recognized.policy);
    this.#repo.activateVault({ id: pending.id, vaultAddress: address, deployTxHash: input.txHash ?? null, soft, now: this.#now() });
    this.#audit(actor.userId, pending.id, 'setup', 'vault_active', address);
    return this.status(actor, input.chainId);
  }

  /** After the user's own on-chain update: re-read the hard policy, clamp the soft one into it. */
  async sync(actor: AutopayActor, chainId: number): Promise<AutopayStatus> {
    const vault = this.#active(actor, chainId);
    try {
      await syncSoftPolicy(this.#eligibility, vault);
    } catch {
      throw new AutopayError('chain_unavailable');
    }
    this.#audit(actor.userId, vault.id, 'hard_policy', 'synced');
    return this.status(actor, chainId);
  }

  async updateSoftPolicy(actor: AutopayActor, chainId: number, next: unknown): Promise<AutopayStatus> {
    const vault = this.#active(actor, chainId);
    const parsed = SoftPolicySchema.safeParse(next);
    if (!parsed.success) throw new AutopayError('invalid_input', parsed.error.issues.map((i) => i.path.join('.') || i.message));
    let hard: HardPolicy;
    try {
      hard = await this.#chain.readPolicy(chainId, vault.vaultAddress!);
    } catch {
      throw new AutopayError('chain_unavailable');
    }
    const violations = validateLocalUpdate(parsed.data, hard);
    if (violations.length) {
      this.#audit(actor.userId, vault.id, 'soft_policy', 'refused_above_hard', violations.join(','));
      throw new AutopayError('soft_policy_too_loose', violations);
    }
    const before = this.#repo.getSoftPolicy(vault.id);
    this.#repo.saveSoftPolicy(vault.id, parsed.data, this.#now());
    this.#audit(actor.userId, vault.id, 'soft_policy', 'updated', diffSummary(before, parsed.data));
    return this.status(actor, chainId);
  }

  async setPaused(actor: AutopayActor, chainId: number, paused: boolean): Promise<AutopayStatus> {
    const vault = this.#active(actor, chainId);
    this.#repo.setPaused(vault.id, paused, this.#now());
    this.#audit(actor.userId, vault.id, 'toggle', paused ? 'paused' : 'resumed');
    return this.status(actor, chainId);
  }

  /** Forgets the local record (after the user revoked on chain, or to start over). Funds stay in the user's vault. */
  async forget(actor: AutopayActor, chainId: number): Promise<AutopayStatus> {
    const vault = this.#repo.liveVault(actor.userId, chainId);
    if (!vault) throw new AutopayError('not_set_up');
    this.#repo.archiveVault(vault.id, this.#now());
    this.#audit(actor.userId, vault.id, 'setup', 'forgotten', vault.vaultAddress ?? undefined);
    return this.status(actor, chainId);
  }

  results(actor: AutopayActor, chainId: number, limit: number): AutopayReport[] {
    this.#allowed(chainId);
    return this.#repo.listResults(actor.userId, chainId, limit);
  }

  result(actor: AutopayActor, ticketId: string): AutopayReport {
    const report = this.#repo.getResult(actor.userId, ticketId);
    if (!report) throw new AutopayError('not_found');
    return report;
  }

  /** Local trail (toggles, soft-policy edits, routing decisions, executions) for the current record. */
  audit(actor: AutopayActor, chainId: number, limit: number) {
    const vault = this.#repo.liveVault(actor.userId, chainId);
    return vault ? this.#repo.listAudit(actor.userId, vault.id, limit) : [];
  }

  /** On-chain trail from the vault's own events. */
  async events(actor: AutopayActor, chainId: number): Promise<VaultEvent[]> {
    const vault = this.#active(actor, chainId);
    try {
      return await this.#chain.events(chainId, vault.vaultAddress!, (vault.deployTxHash as Hex | null) ?? null);
    } catch {
      throw new AutopayError('chain_unavailable');
    }
  }

  /** The contract ABI, so the page encodes the owner's own calls (deposit, limits, recipients, revoke). */
  abi() {
    return vaultArtifact().abi;
  }

  /** Earlier vaults that can still be restarted: owned by this wallet and running the CURRENT vault code. */
  async #restartable(actor: AutopayActor, chainId: number): Promise<string[]> {
    const live = this.#repo.liveVault(actor.userId, chainId)?.vaultAddress;
    const candidates = this.#repo.previousVaultAddresses(actor.userId, chainId).filter((v) => v !== live);
    if (candidates.length === 0 || !this.#chain.hasRpc(chainId)) return [];
    const checks = await Promise.all(candidates.map((v) => this.#chain.recognize(chainId, v as Address, actor.address)));
    return candidates.filter((_, i) => checks[i]!.ok);
  }

  #allowed(chainId: number): void {
    if (!this.#chainIds.includes(chainId)) throw new AutopayError('chain_not_allowed');
  }

  #active(actor: AutopayActor, chainId: number): AutopayVaultRow {
    this.#allowed(chainId);
    const vault = this.#repo.liveVault(actor.userId, chainId);
    if (!vault || vault.status !== 'active' || !vault.vaultAddress) throw new AutopayError('not_set_up');
    return vault;
  }

  #audit(userId: string, vaultId: string, action: string, outcome: string, detail?: string): void {
    this.#repo.audit({ userId, vaultId, action, outcome, ...(detail ? { detail } : {}), now: this.#now() });
  }
}

function publicVault(vault: AutopayVaultRow, executorBalanceWei: string | null, executorMinGasWei: string | null): NonNullable<AutopayStatus['vault']> {
  return {
    id: vault.id, vaultAddress: vault.vaultAddress, ownerAddress: vault.ownerAddress, executorAddress: vault.executorAddress,
    executorBalanceWei, executorMinGasWei, paused: vault.paused, deployTxHash: vault.deployTxHash,
  };
}

function serialize(hard: HardPolicy, nowSec: number): SerializedHardPolicy {
  return {
    ...hard,
    tokens: hard.tokens.map((t) => {
      const rolled = nowSec >= t.periodStart + t.periodDuration;
      const spent = rolled ? 0n : t.spentInPeriod;
      return {
        token: t.token, maxPerTx: t.maxPerTx.toString(), periodLimit: t.periodLimit.toString(), periodDuration: t.periodDuration,
        periodStart: t.periodStart, spentInPeriod: spent.toString(), remainingInPeriod: (t.periodLimit - spent).toString(), balance: t.balance.toString(),
      };
    }),
  };
}

const UINT = /^(0|[1-9]\d{0,77})$/;

export function setupProblems(input: SetupInput, nowSec: number, owner: string): string[] {
  const out: string[] = [];
  if (!Number.isSafeInteger(input.expiry) || input.expiry < nowSec + 60 || input.expiry > nowSec + 365 * DAY) out.push('expiry');
  if (!Number.isSafeInteger(input.minInterval) || input.minInterval < 0 || input.minInterval > 3650 * DAY) out.push('minInterval');
  if (input.recipients.length < 1 || input.recipients.length > 50) out.push('recipients');
  const seen = new Set<string>();
  for (const r of input.recipients) {
    if (!isAddress(r) || r.toLowerCase() === zeroAddress) out.push(`recipient:${r}`);
    else if (seen.has(r.toLowerCase())) out.push(`duplicate_recipient:${r}`);
    seen.add(r.toLowerCase());
  }
  if (input.tokens.length < 1 || input.tokens.length > 20) out.push('tokens');
  const tokens = new Set<string>();
  for (const t of input.tokens) {
    const id = t.token.toLowerCase();
    if (!isAddress(t.token)) { out.push(`token:${t.token}`); continue; }
    if (tokens.has(id)) out.push(`duplicate_token:${t.token}`);
    tokens.add(id);
    if (!UINT.test(t.maxPerTx) || !UINT.test(t.periodLimit) || BigInt(t.maxPerTx) === 0n || BigInt(t.maxPerTx) > BigInt(t.periodLimit)) {
      out.push(`limits:${t.token}`);
    }
    if (!Number.isSafeInteger(t.periodDuration) || t.periodDuration < 60 || t.periodDuration > 365 * DAY) out.push(`periodDuration:${t.token}`);
  }
  if (!UINT.test(input.depositWei)) out.push('depositWei');
  if (!isAddress(owner)) out.push('owner');
  return out;
}

function diffSummary(before: SoftPolicy | undefined, after: SoftPolicy): string {
  if (!before) return 'initial';
  const changes: string[] = [];
  if (before.paused !== after.paused) changes.push(`paused:${before.paused}->${after.paused}`);
  if (before.expiry !== after.expiry) changes.push(`expiry:${before.expiry}->${after.expiry}`);
  if (before.minInterval !== after.minInterval) changes.push(`minInterval:${before.minInterval}->${after.minInterval}`);
  const removed = before.recipients.filter((r) => !after.recipients.includes(r)).length;
  const added = after.recipients.filter((r) => !before.recipients.includes(r)).length;
  if (removed || added) changes.push(`recipients:-${removed}+${added}`);
  for (const t of after.tokens) {
    const b = before.tokens.find((x) => x.token === t.token);
    if (!b) changes.push(`token_enabled:${t.token}`);
    else {
      if (b.maxPerTx !== t.maxPerTx) changes.push(`maxPerTx:${t.token}:${b.maxPerTx}->${t.maxPerTx}`);
      if (b.periodLimit !== t.periodLimit) changes.push(`periodLimit:${t.token}:${b.periodLimit}->${t.periodLimit}`);
    }
  }
  for (const b of before.tokens) if (!after.tokens.some((t) => t.token === b.token)) changes.push(`token_disabled:${b.token}`);
  return changes.join(';').slice(0, 1000) || 'no_change';
}

export { subsetViolations };
