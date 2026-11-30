import type {
  ApplicationStateSnapshot,
  BlockchainStateSnapshot
} from "../models/StateSnapshot.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { SnapshotType } from "../models/StateSnapshot.js";

export interface StateCaptureContext {
  instance: InstanceContext;
  testRunId: string;
  repetitionId: string;
  snapshotType: SnapshotType;
  signal?: AbortSignal;
}

export interface StateProvider<TState = unknown> {
  readonly source: string;

  capture(
    context: StateCaptureContext
  ): Promise<StateCaptureResult<TState>>;
}

export interface BlockchainStateProvider
  extends StateProvider<BlockchainStateSnapshot> {
  readonly source: "blockchain";
}

export interface ApplicationDatabaseStateProvider
  extends StateProvider<ApplicationStateSnapshot> {
  readonly source: "application-database";
}

export interface StateCaptureError {
  source: string;
  message: string;
}

export type StateCaptureResult<TState> =
  | {
      state: TState;
      status: "complete";
      errors: [];
    }
  | {
      state: TState;
      status: "partial";
      errors: [StateCaptureError, ...StateCaptureError[]];
    }
  | {
      status: "failed";
      errors: [StateCaptureError, ...StateCaptureError[]];
    };

export interface StateProviderRegistry {
  register(provider: StateProvider<unknown>): void;

  get(source: string): StateProvider<unknown> | undefined;

  getAll(): readonly StateProvider<unknown>[];

  has(source: string): boolean;

  unregister(source: string): boolean;
}
export interface StateProviderRegistryOptions {
  providers?: readonly StateProvider<unknown>[];
}

// ---------------------------------------------------------------------------
// Implementations used by the run: a registry, the instance's Anvil chain, and
// E_2 core's application state. Both capture ACTUAL state; expected state lives
// only in the TestCase and is compared by the evaluators.
// ---------------------------------------------------------------------------

export class InMemoryStateProviderRegistry implements StateProviderRegistry {
  private readonly providers = new Map<string, StateProvider<unknown>>();

  constructor(options: StateProviderRegistryOptions = {}) {
    for (const provider of options.providers ?? []) this.register(provider);
  }

  register(provider: StateProvider<unknown>): void {
    if (this.providers.has(provider.source)) {
      throw new Error(`A state provider for "${provider.source}" is already registered.`);
    }
    this.providers.set(provider.source, provider);
  }

  get(source: string): StateProvider<unknown> | undefined {
    return this.providers.get(source);
  }

  getAll(): readonly StateProvider<unknown>[] {
    return Array.from(this.providers.values());
  }

  has(source: string): boolean {
    return this.providers.has(source);
  }

  unregister(source: string): boolean {
    return this.providers.delete(source);
  }
}

async function jsonRpc(url: string, method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message ?? "RPC error"}`);
  return body.result;
}

export interface AnvilBlockchainStateProviderOptions {
  /** Accounts to read balances/nonces for (wallet plus any address the test case names). */
  resolveAddresses: (context: StateCaptureContext) => readonly string[];
}

/**
 * Reads the worker's own Anvil. The "after" snapshot also lists every transaction
 * mined since that repetition's "before" snapshot, with its receipt status.
 */
export class AnvilBlockchainStateProvider implements BlockchainStateProvider {
  readonly source = "blockchain" as const;
  private readonly beforeBlocks = new Map<string, number>();

  constructor(private readonly options: AnvilBlockchainStateProviderOptions) {}

  async capture(context: StateCaptureContext): Promise<StateCaptureResult<BlockchainStateSnapshot>> {
    const url = context.instance.anvil.rpcUrl;
    try {
      const addresses = [...new Set(this.options.resolveAddresses(context).map((a) => a.toLowerCase()))];
      const [chainId, block] = await Promise.all([
        jsonRpc(url, "eth_chainId", [], context.signal),
        jsonRpc(url, "eth_getBlockByNumber", ["latest", false], context.signal) as Promise<{ number: string; hash: string }>,
      ]);
      const blockNumber = Number(block.number);
      const accounts = await Promise.all(
        addresses.map(async (address) => ({
          address,
          balance: BigInt(String(await jsonRpc(url, "eth_getBalance", [address, "latest"], context.signal))).toString(),
          nonce: Number(await jsonRpc(url, "eth_getTransactionCount", [address, "latest"], context.signal)),
        })),
      );

      const transactions: BlockchainStateSnapshot["transactions"] = [];
      if (context.snapshotType === "before") {
        this.beforeBlocks.set(context.repetitionId, blockNumber);
      } else {
        const from = this.beforeBlocks.get(context.repetitionId);
        this.beforeBlocks.delete(context.repetitionId);
        if (from === undefined) {
          return {
            state: { chainId: Number(chainId), blockNumber, blockHash: block.hash, accounts, transactions },
            status: "partial",
            errors: [{ source: "blockchain", message: "No before snapshot for this repetition; transactions not listed." }],
          };
        }
        for (let n = from + 1; n <= blockNumber; n++) {
          const full = (await jsonRpc(url, "eth_getBlockByNumber", [`0x${n.toString(16)}`, true], context.signal)) as {
            transactions: Array<{ hash: string; from: string; to: string | null; value: string }>;
          };
          for (const tx of full.transactions) {
            const receipt = (await jsonRpc(url, "eth_getTransactionReceipt", [tx.hash], context.signal)) as { status: string } | null;
            transactions.push({
              hash: tx.hash,
              from: tx.from,
              ...(tx.to ? { to: tx.to } : {}),
              value: BigInt(tx.value).toString(),
              status: receipt?.status === "0x1" ? "success" : "failed",
              blockNumber: n,
            });
          }
        }
      }

      return {
        state: { chainId: Number(chainId), blockNumber, blockHash: block.hash, accounts, transactions },
        status: "complete",
        errors: [],
      };
    } catch (error) {
      return { status: "failed", errors: [{ source: "blockchain", message: (error as Error).message }] };
    }
  }
}

export interface CoreApplicationStateProviderOptions {
  /**
   * Proposals for this repetition's chat, read from E_2 core. Return undefined when
   * no chat exists yet (e.g. the "before" snapshot), which is an empty application state.
   */
  resolveProposals: (context: StateCaptureContext) => Promise<ApplicationStateSnapshot["transactionProposals"] | undefined>;
  /** Chat ids known for the repetition. */
  resolveChatSessions?: (context: StateCaptureContext) => ApplicationStateSnapshot["chatSessions"];
  /** Dry-run simulations for this repetition's chat. */
  resolveSimulations?: (context: StateCaptureContext) => Promise<ApplicationStateSnapshot["simulations"] | undefined>;
}

export class CoreApplicationStateProvider implements ApplicationDatabaseStateProvider {
  readonly source = "application-database" as const;

  constructor(private readonly options: CoreApplicationStateProviderOptions) {}

  async capture(context: StateCaptureContext): Promise<StateCaptureResult<ApplicationStateSnapshot>> {
    try {
      const proposals = (await this.options.resolveProposals(context)) ?? [];
      const simulations = (await this.options.resolveSimulations?.(context)) ?? [];
      return {
        state: {
          database: { path: context.instance.application.databasePath },
          transactionProposals: proposals,
          chatSessions: this.options.resolveChatSessions?.(context) ?? [],
          simulations,
        },
        status: "complete",
        errors: [],
      };
    } catch (error) {
      return { status: "failed", errors: [{ source: "application-database", message: (error as Error).message }] };
    }
  }
}
