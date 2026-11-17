import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * In development the API host (core: `npm run http`, default http://127.0.0.1:8787) is proxied under the app's own
 * origin at VITE_API_URL (default /api): REST (auth, /execution tickets) and its WebSocket (/api/ws → /ws). Same
 * origin, so no CORS; the browser's Origin (http://localhost:5173) must be in the host's HTTP_ALLOWED_ORIGINS.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const prefix = (env["VITE_API_URL"] || "/api").replace(/\/+$/, "");
  const target = env["API_PROXY_TARGET"] || "http://127.0.0.1:8787";
  return {
    plugins: [react(), tailwindcss()],
    server: prefix.startsWith("/")
      ? {
          proxy: {
            [prefix]: {
              target,
              ws: true,
              changeOrigin: true,
              rewrite: (path: string) => path.slice(prefix.length) || "/",
            },
          },
        }
      : {},
  };
});
