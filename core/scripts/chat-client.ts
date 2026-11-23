// chat-client.ts — development client for the WebSocket chat route.
// Signs up / logs in a dev account (username + password), then proves the wallet with SIWE
// using a local test key (CHAT_CLIENT_USER / CHAT_CLIENT_PASSWORD override the defaults); opens /ws, creates (or reuses) a chat and sends
// each line you type. Prints every server message.
//
//   npm run chat:client                                  # new random wallet + dev account, new chat
//   CHAT_CLIENT_KEY=0x<64 hex> npm run chat:client       # same wallet every time
//   npm run chat:client -- --chat <chatSessionId>        # continue a chat (same wallet only)
//
// Commands while chatting: /cancel  /history  /quit
// Development only: never point it at production with a real wallet key.

import readline from 'node:readline';
import { createSiweMessage } from 'viem/siwe';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import WebSocket from 'ws';

const BASE = process.env['CHAT_CLIENT_URL'] ?? `http://${process.env['HTTP_HOST'] ?? '127.0.0.1'}:${process.env['HTTP_PORT'] ?? '8787'}`;
const key = (process.env['CHAT_CLIENT_KEY'] as `0x${string}` | undefined) ?? generatePrivateKey();
const account = privateKeyToAccount(key);
const chatArg = process.argv.indexOf('--chat');
let chatSessionId: string | undefined = chatArg >= 0 ? process.argv[chatArg + 1] : undefined;

async function post(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Account login (username + password), then the wallet proves itself with SIWE. */
async function login(): Promise<string> {
  // Dev account tied to the wallet, so the same CHAT_CLIENT_KEY always logs into the same account.
  const username = process.env['CHAT_CLIENT_USER'] ?? `dev_${account.address.slice(2, 10).toLowerCase()}`;
  const password = process.env['CHAT_CLIENT_PASSWORD'] ?? 'dev-password-not-secret';

  const signup = await post('/auth/signup', { username, password });
  if (signup.status !== 201 && signup.status !== 409) throw new Error(`signup failed: ${signup.status} ${JSON.stringify(signup.data)}`);
  const step1 = await post('/auth/login', { username, password });
  const loginToken = step1.data['loginToken'];
  if (step1.status !== 200 || typeof loginToken !== 'string') throw new Error(`login failed: ${step1.status} ${JSON.stringify(step1.data)}`);

  const { nonce, domain, chainIds } = (await (await fetch(`${BASE}/auth/nonce`)).json()) as {
    nonce: string; domain: string; chainIds: number[];
  };
  const message = createSiweMessage({
    domain, address: account.address, uri: `http://${domain}`, version: '1', chainId: chainIds[0]!, nonce,
    statement: 'Sign in to the wallet agent (dev client).',
  });
  const signature = await account.signMessage({ message });
  const step2 = await post('/auth/siwe', { loginToken, message, signature, accountType: 'eoa' });
  const token = step2.data['token'];
  if (step2.status !== 200 || typeof token !== 'string') throw new Error(`wallet sign-in failed: ${step2.status} ${JSON.stringify(step2.data)}`);
  console.error(`[login] ${username} / ${account.address} until ${new Date(step2.data['expiresAt'] as number).toLocaleString()}`);
  return token;
}

function describe(m: Record<string, unknown>): string {
  switch (m['type']) {
    case 'chat.status': {
      const e = m['event'] as { type: string; index?: number; total?: number; state?: string };
      return `  · ${e.type}${e.type === 'step' ? ` ${e.index! + 1}/${e.total} ${e.state}` : ''}`;
    }
    case 'chat.answer': return `\nagent> ${m['text']}${m['status'] !== 'completed' ? `  [${m['status']}]` : ''}`;
    case 'chat.question': return `\nagent (question)> ${m['text']}`;
    case 'chat.warning': return `  ! ${m['message']}`;
    case 'chat.blocked': return `\nagent [blocked: ${m['reasonCode']}]> ${m['message']}`;
    case 'chat.error': case 'error': return `  ✗ ${m['code']}: ${m['message']}`;
    case 'chat.history.result':
      return (m['messages'] as { role: string; content: string }[]).map((x) => `  ${x.role}: ${x.content}`).join('\n');
    default: return `  ${m['type']} ${JSON.stringify(m)}`;
  }
}

const token = await login();
const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`);
let nextId = 0;
const send = (type: string, payload: unknown) => ws.send(JSON.stringify({ id: `m${++nextId}`, type, payload }));
const waiters: ((m: Record<string, unknown>) => boolean)[] = [];

ws.on('message', (data) => {
  const m = JSON.parse(String(data)) as Record<string, unknown>;
  if (m['type'] !== 'auth.ok' && m['type'] !== 'chat.created' && m['type'] !== 'chat.accepted') console.log(describe(m));
  for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!(m)) waiters.splice(i, 1);
});
ws.on('close', (code) => { console.error(`[ws closed ${code}]`); process.exit(code === 1000 ? 0 : 1); });
const until = (pred: (m: Record<string, unknown>) => boolean) => new Promise<Record<string, unknown>>((resolve) => {
  waiters.push((m) => (pred(m) ? (resolve(m), true) : false));
});

await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
send('auth', { token });
await until((m) => m['type'] === 'auth.ok');
if (!chatSessionId) {
  send('chat.create', {});
  chatSessionId = (await until((m) => m['type'] === 'chat.created'))['chatSessionId'] as string;
}
console.error(`[chat] ${chatSessionId}   (continue later: CHAT_CLIENT_KEY=${key} npm run chat:client -- --chat ${chatSessionId})`);

// Lines are read while a turn runs, so /cancel can interrupt it. New prompts wait for the
// current turn (the server would answer CHAT_BUSY anyway).
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const FINAL = ['chat.answer', 'chat.question', 'chat.blocked', 'chat.error', 'error'];
let turn: Promise<unknown> = Promise.resolve();
let quitting = false;
rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  if (line === '/cancel') return send('chat.cancel', { chatSessionId });
  if (line === '/history') return send('chat.history', { chatSessionId, limit: 20 });
  turn = turn.then(async () => {
    if (line === '/quit') {
      quitting = true;
      ws.close(1000);
      return;
    }
    const done = until((m) => FINAL.includes(m['type'] as string));
    send('chat.send', { chatSessionId, text: line });
    await done;
  });
});
rl.on('close', () => void turn.then(() => !quitting && ws.close(1000)));
