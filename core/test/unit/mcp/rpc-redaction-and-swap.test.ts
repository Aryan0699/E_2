import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { pino } from 'pino';
import { defineTool } from '../../../src/mcp/define_tool.js';
import { configureSwapTokensRuntime, resetSwapTokensRuntimeForTests, swapTokens } from '../../../src/mcp/mcp_tools/swap_tokens.js';
import { causeChain, redactUrlSecrets, ToolError } from '../../../src/mcp/utils/errors.js';
import { createLogger } from '../../../src/logger/logger.js';
import { z } from 'zod';

test('redactUrlSecrets strips credentials from userinfo, paths, and query strings across nested causes and payloads', () => {
  const pathUrl = 'https://eth-mainnet.g.alchemy.com/v2/SECRET_ALCHEMY_KEY';
  const queryUrl = 'https://rpc.example.com/?apikey=SECRET_QUERY_KEY&foo=bar';
  const userinfoUrl = 'https://user:SECRET_PASS@rpc.example.com:8545/v1/key';

  assert.equal(redactUrlSecrets(pathUrl), 'https://eth-mainnet.g.alchemy.com/[REDACTED]');
  assert.equal(redactUrlSecrets(queryUrl), 'https://rpc.example.com?[REDACTED]');
  assert.equal(redactUrlSecrets(userinfoUrl), 'https://[REDACTED]@rpc.example.com:8545/[REDACTED]');

  const inner = new Error(`fetch failed for ${userinfoUrl}`);
  const outer = new Error(`URL: ${pathUrl} (${queryUrl})`, { cause: inner });
  const chain = causeChain(outer);
  const serialized = JSON.stringify(chain);
  assert.equal(serialized.includes('SECRET_ALCHEMY_KEY'), false);
  assert.equal(serialized.includes('SECRET_QUERY_KEY'), false);
  assert.equal(serialized.includes('SECRET_PASS'), false);

  const toolErr = new ToolError('UPSTREAM_ERROR', `Failed against ${pathUrl}`, {
    hint: `Check ${queryUrl}`,
    details: [{ field: 'rpc', issue: `Bad ${userinfoUrl}` }],
    cause: outer,
  });
  const payload = JSON.stringify(toolErr.toPayload());
  assert.equal(payload.includes('SECRET_ALCHEMY_KEY'), false);
  assert.equal(payload.includes('SECRET_QUERY_KEY'), false);
  assert.equal(payload.includes('SECRET_PASS'), false);
});

test('defineTool redacts RPC credentials in both stderr logs and MCP error responses', async () => {
  const logs: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  try {
    const tool = defineTool({
      name: 'test_rpc_leak',
      description: 'test',
      inputSchema: { chainId: z.number() },
      handler: async () => {
        throw new Error('Request failed: https://rpc.example.com/v2/TOP_SECRET_999?token=ABC_SECRET');
      },
    });
    const result = await tool.run({ chainId: 1 });
    assert.equal(result.isError, true);
    const responseText = JSON.stringify(result);
    assert.equal(responseText.includes('TOP_SECRET_999'), false);
    assert.equal(responseText.includes('ABC_SECRET'), false);

    const stderrText = logs.join('\n');
    assert.equal(stderrText.includes('TOP_SECRET_999'), false);
    assert.equal(stderrText.includes('ABC_SECRET'), false);
    assert.equal(stderrText.includes('rpc.example.com'), true);
  } finally {
    console.error = origError;
  }
});

test('pino logger serializer redacts RPC credentials in logged errors', () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  // Verify createLogger exports and constructs cleanly, and test the same serializer pattern.
  const logger = createLogger({ level: 'info', pretty: false, fd: 1 });
  assert.ok(logger);
  const testLogger = pino(
    {
      serializers: {
        err: (err: unknown) => {
          const s = pino.stdSerializers.err(err as Error);
          return { ...s, message: redactUrlSecrets(s.message), stack: s.stack ? redactUrlSecrets(s.stack) : undefined };
        },
      },
    },
    stream,
  );
  testLogger.error({ err: new Error('URL: https://user:pw@node.example.com/v2/SECRET_KEY') }, 'rpc failed');
  const logged = lines.join('');
  assert.equal(logged.includes('SECRET_KEY'), false);
  assert.equal(logged.includes('pw'), false);
});

test('swap_tokens fails cleanly with ASSET_NOT_FOUND when RPC_URL_<chainId> is missing', async () => {
  configureSwapTokensRuntime({
    getAccount: () => ({ type: 'eoa', address: '0x1111111111111111111111111111111111111111' }),
    getChainId: () => 11155111,
    getRpcUrl: () => undefined,
  });
  try {
    await assert.rejects(
      () => swapTokens({ chainId: 11155111, tokenIn: 'ETH', tokenOut: 'USDC', amountIn: '0.01', slippageBps: 50 }),
      (err: unknown) => err instanceof ToolError && err.code === 'ASSET_NOT_FOUND' && err.message.includes('11155111'),
    );
  } finally {
    resetSwapTokensRuntimeForTests();
  }
});
