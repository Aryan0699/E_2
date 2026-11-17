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

/** The API host (core: `npm run http`): a path proxied by the dev server, or a full URL. No trailing slash. */
const apiUrl = (env["VITE_API_URL"] || "/api").replace(/\/+$/, "");

/** The API host's WebSocket: VITE_WS_URL, or the API URL's /ws with ws(s):// (same origin when the API is a path). */
function wsUrl(): string {
  if (env["VITE_WS_URL"]) return env["VITE_WS_URL"];
  const base = new URL(`${apiUrl}/ws`, window.location.href);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return base.toString();
}

export const appConfig = {
  apiUrl,
  /** Ticket routes: GET /tickets/:id, POST approve | steps/:n | reject (Bearer token from sign-in). */
  executionApiUrl: `${apiUrl}/execution`,
  get wsUrl() {
    return wsUrl();
  },
  chains: chainSettings(),
};
