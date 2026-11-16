import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { WagmiProvider } from 'wagmi';

import { App } from './App.js';
import './styles.css';
import { wagmiConfig } from './wagmi.js';

const queryClient = new QueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {wagmiConfig ? (
      <WagmiProvider config={wagmiConfig}>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </WagmiProvider>
    ) : (
      <main>
        <p className="notice warn">
          No chain is configured. Set VITE_CHAIN_IDS and VITE_RPC_URL_&lt;id&gt; for each chain (see web/.env.example).
        </p>
      </main>
    )}
  </StrictMode>,
);
