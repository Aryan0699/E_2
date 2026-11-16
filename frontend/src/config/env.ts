/** Build-time settings for the wallet + execution flow (VITE_*). See .env.example. */
const env = import.meta.env as Record<string, string | undefined>;

export interface ChainSetting {
  readonly id: number;
  readonly rpcUrl: string;
  readonly name: string;
  readonly symbol: string;
}

/** Chains the wallet may be asked to use: every id in VITE_CHAIN_IDS that has VITE_RPC_URL_<id>. */
function chainSettings(): ChainSetting[] {
  return (env["VITE_CHAIN_IDS"] ?? "")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .flatMap((id) => {
      const rpcUrl = env[`VITE_RPC_URL_${id}`];
      if (!rpcUrl) {
        console.warn(`VITE_RPC_URL_${id} is not set; chain ${id} is not available in this app`);
        return [];
      }
      return [
        {
          id,
          rpcUrl,
          name: env[`VITE_CHAIN_NAME_${id}`] || `Chain ${id}`,
          symbol: env[`VITE_CHAIN_SYMBOL_${id}`] || "ETH",
        },
      ];
    });
}

export const appConfig = {
  /** Path (proxied in dev to EXECUTION_PROXY_TARGET) or full URL of the execution API (HTTP + SSE). */
  executionApiUrl: env["VITE_EXECUTION_API_URL"] || "/api/execution",
  chains: chainSettings(),
  /** DEVELOPMENT ONLY: sent as x-dev-user to `npm run execution:serve`. Empty with a real backend. */
  devUser: env["VITE_DEV_USER"] || undefined,
};
