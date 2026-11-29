/**
 * End-to-end check of the MCP server: starts it over stdio exactly like a real
 * client would, lists the tools, and calls each one with a known input.
 *
 *   npm run db:seed      # first, so the DB-backed checks have data
 *   npm run vault:seed-test -- --user mcp_check --session mcp_check   # <Placeholder_Number1>=10, <Placeholder_Number2>=5
 *   npm run mcp:check
 *
 * The server runs as host user/session "mcp_check" (override with MCP_HOST_USER_ID /
 * MCP_HOST_SESSION_ID), so reference_calculator can read those placeholders.
 *
 * PASS = got the expected result or error code. Network tools need internet
 * access and the matching keys in core/.env.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const EXPECTED_TOOLS = [
  'build_txn', 'build_smart_txn', 'get_sol_code', 'resolve', 'fiat_fetch',
  'reference_calculator', 'get_abi', 'read_chain', 'extract', 'propose_transaction', 'swap_tokens', 'continue_swap', 'execution_status',
];
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

let passed = 0;
let failed = 0;
const mark = (ok: boolean) => (ok ? (passed++, 'PASS') : (failed++, 'FAIL'));

const client = new Client({ name: 'check-mcp', version: '1.0.0' });
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
env['MCP_HOST_USER_ID'] ||= 'mcp_check';
env['MCP_HOST_SESSION_ID'] ||= 'mcp_check';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--env-file-if-exists=.env', '--import', 'tsx', 'src/mcp/server.ts'],
  env,
  stderr: 'ignore',
});

async function call(group: string, name: string, args: Record<string, unknown>, expect: string) {
  let got: string;
  let text = '';
  try {
    const r: any = await client.callTool({ name, arguments: args });
    text = r.content?.[0]?.text ?? '';
    got = 'OK';
    if (r.isError) {
      try { got = JSON.parse(text).error?.code ?? 'ERROR'; } catch { got = 'ERROR'; }
    }
    // The SDK rejects schema violations itself, before the tool runs
    if (r.isError && text.startsWith('MCP error -32602')) got = 'INVALID_INPUT';
  } catch (e: any) {
    got = `PROTOCOL_ERROR (${e.message.slice(0, 80)})`;
  }
  const preview = got === 'OK' ? text.replace(/\s+/g, ' ').slice(0, 70) : '';
  console.log(`${mark(got === expect)}  [${group}] ${name} ${JSON.stringify(args).slice(0, 60)} -> ${got} ${preview}`);
  return text;
}

console.log('1. Server');
await client.connect(transport);
console.log(`${mark(true)}  server started and connected`);

console.log('\n2. Tool listing');
const listed = (await client.listTools()).tools.map((t) => t.name);
for (const name of EXPECTED_TOOLS) console.log(`${mark(listed.includes(name))}  listed: ${name}`);

console.log('\n3. Database (contract_references)');
await call('db', 'build_txn', { to: 'test_wallet', value: '0.01' }, 'OK');
await call('db', 'build_txn', { to: '  USDC ', value: '0.01' }, 'OK');
await call('db', 'build_txn', { to: 'broken_contract', value: '0.01' }, 'REFERENCE_DATA_INVALID');
await call('db', 'build_txn', { to: 'no_such_name', value: '0.01' }, 'REFERENCE_NOT_FOUND');
await call('db', 'build_smart_txn', {
  to: 'weth', value: '0', function_name: 'withdraw', input_types: ['uint256'], output_types: [], parameters: ['1000'],
}, 'OK');
await call('db', 'get_sol_code', { contract_address: 'broken_contract' }, 'REFERENCE_DATA_INVALID');

console.log('\n4. Database (reference_calculator: vault placeholders)');
const first = await call('db', 'reference_calculator', { expression: '(<Placeholder_Number1> + <Placeholder_Number2>) * <Placeholder_Number1>' }, 'OK');
let ref = '';
try { ref = JSON.parse(first).reference; } catch { /* first call failed */ }
if (ref) await call('db', 'reference_calculator', { expression: `${ref} - <Placeholder_Number2>` }, 'OK');
await call('db', 'reference_calculator', { expression: '<Placeholder_Number1> > <Placeholder_Number2>' }, 'OK');
await call('db', 'reference_calculator', { expression: '<Placeholder_Number999> + <Placeholder_Number1>' }, 'REFERENCE_NOT_FOUND');
// Old calc_ result names are no longer references: rejected before any lookup.
await call('db', 'reference_calculator', { expression: 'calc_0000000000000000 + <Placeholder_Number1>' }, 'INVALID_INPUT');
await call('db', 'reference_calculator', { expression: '10 + 5' }, 'INVALID_INPUT');

console.log('\n5. Logic only (no DB, no network)');
await call('logic', 'build_txn', { to: USDC, value: '0.5' }, 'OK');
await call('logic', 'build_txn', { to: USDC, value: '-1' }, 'INVALID_INPUT');

console.log('\n6. Network (needs internet + keys in .env)');
await call('net', 'get_abi', { contract_address: USDC, tag: 1 }, 'OK');
await call('net', 'get_sol_code', { contract_address: 'dai', function_name: 'transfer' }, 'OK');
await call('net', 'fiat_fetch', { base_asset: 'ETH', target_asset: 'USD' }, 'OK');
await call('net', 'read_chain', { operation: 'block_read', chain_id: 1, block_identifier: 'latest' }, 'OK');
await call('net', 'extract', { urls: ['https://example.com'], max_pages: 1 }, 'OK');

await client.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
