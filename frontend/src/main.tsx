import { StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider } from "wagmi";
import App from "./app/App";
import { AppProvider } from "./app/AppContext";
import { wagmiConfig } from "./features/wallet/wagmi";
import "./styles/index.css";
import "./styles/app.css";

const queryClient = new QueryClient();

/** The user's wallet (wagmi) for the execution flow; without a configured chain the app still runs (mock pages). */
function WalletProviders({ children }: { children: ReactNode }) {
  if (!wagmiConfig) return <>{children}</>;
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WalletProviders>
      <AppProvider>
        <App />
      </AppProvider>
    </WalletProviders>
  </StrictMode>,
);
