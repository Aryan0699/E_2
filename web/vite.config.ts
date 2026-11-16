import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

/**
 * In development the execution API is proxied under the app's own origin (default /api/execution →
 * http://127.0.0.1:8788), so the browser needs no CORS and cookies stay first-party. Server-Sent Events pass through
 * the proxy as a normal streaming response.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const prefix = env['VITE_EXECUTION_API_URL'] ?? '/api/execution';
  const target = env['EXECUTION_PROXY_TARGET'] ?? 'http://127.0.0.1:8788';
  return {
    plugins: [react()],
    server: prefix.startsWith('/')
      ? {
        proxy: {
          [prefix]: {
            target,
            changeOrigin: true,
            rewrite: (path: string) => path.slice(prefix.length) || '/',
          },
        },
      }
      : {},
  };
});
