/**
 * Chat backend: "mock" (demo data, default) or "live" (the API host: sign-in, then chat over its WebSocket).
 * Set VITE_CHAT_MODE=live in frontend/.env. Other pages keep following VITE_API_MODE.
 */
export const chatMode: "live" | "mock" = import.meta.env["VITE_CHAT_MODE"] === "live" ? "live" : "mock";
