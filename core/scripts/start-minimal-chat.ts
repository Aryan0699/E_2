import { fileURLToPath } from "node:url";

// Select the alternative runtime without editing core/.env or the default runtime.
process.env.CHAT_AGENT_MODULE = fileURLToPath(new URL("../../agents/openai-sdk/src/minimal/chat-runtime.ts", import.meta.url));
await import("../src/http/server.js");
