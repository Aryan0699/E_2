import { fileURLToPath } from 'node:url';
process.env.CHAT_AGENT_MODULE = fileURLToPath(new URL('../../agents/openai-sdk/src/planned/chat-runtime.ts', import.meta.url));
await import('../src/http/server.js');
