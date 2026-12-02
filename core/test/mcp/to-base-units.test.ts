import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFunctionData, erc20Abi } from 'viem';
import { initDatabase, closeDatabase } from '../../src/db/index.js';
import { createVaultContainer } from '../../src/container.js';
import { createReferenceGate } from '../../src/chat/reference-gate.js';
import {
  getReferenceOrigin,
  recordReferenceOrigins,
} from '../../src/repositories/reference-origins.repository.js';
import {
  configureToBaseUnitsRuntime,
  resetToBaseUnitsRuntimeForTests,
  toBaseUnits,
} from '../../src/mcp/mcp_tools/to_base_units.js';
import {
  configureReferenceCalculatorRuntime,
  referenceCalculator,
  resetReferenceCalculatorRuntimeForTests,
} from '../../src/mcp/mcp_tools/reference_calculator.js';
import { callHostScope, HOST_META_KEY } from '../../src/mcp/host_context.js';
import { buildSmartTxn } from '../../src/mcp/mcp_tools/build_smart_txn.js';
import { tools } from '../../src/mcp/registry.js';
import { StaticKeyProvider, testConfig, testLogger } from '../helpers.js';
const A = { userId: 'u1', chatSessionId: 's1' },
  B = { userId: 'u2', chatSessionId: 's2' };
const CUSTOM = '0x3333333333333333333333333333333333333333',
  USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
let dir: string,
  config: ReturnType<typeof testConfig>,
  vault: ReturnType<typeof createVaultContainer>,
  gate: ReturnType<typeof createReferenceGate>;
let reads: Record<string, unknown>[],
  decimals = 6,
  rpcChain = 11155111,
  rpcFails = false;
const seed = (value: string, scope = A) =>
  vault.vault.saveNumberPlaceholder(
    { userId: scope.userId, sessionId: scope.chatSessionId, source: 'USER' },
    value,
  );
const valueOf = (ref: string, scope = A) =>
  vault.vault.findMappingsByName({ userId: scope.userId, sessionId: scope.chatSessionId, source: 'USER' }, [
    ref,
  ])[0]?.placeholder_value;
const count = () =>
  vault.vault.listMappings({ userId: A.userId, sessionId: A.chatSessionId, limit: 10000 }).length;
function configure() {
  configureToBaseUnitsRuntime({
    gate,
    getScope: () => A,
    getChainId: () => 11155111,
    getRpcUrl: () => 'http://unused.invalid',
    saveNumberPlaceholder: (scope, value) => seed(value, scope),
    getOrigin: getReferenceOrigin,
    recordOrigin: (scope, origin) => recordReferenceOrigins(scope, [origin]),
    clientFor: () =>
      ({
        getChainId: async () => rpcChain,
        getBlockNumber: async () => 123n,
        readContract: async (request: Record<string, unknown>) => {
          reads.push(request);
          if (rpcFails) throw new Error('private RPC');
          return decimals;
        },
      }) as never,
  });
}
before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exact-units-')));
  config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db'), VAULT_DB_PATH: path.join(dir, 'vault.db') });
  vault = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  initDatabase({
    config,
    logger: testLogger(config),
    keyProvider: new StaticKeyProvider(),
    vault: vault.vault,
  });
  gate = createReferenceGate({ vault: vault.vault });
});
beforeEach(() => {
  reads = [];
  decimals = 6;
  rpcChain = 11155111;
  rpcFails = false;
  configure();
});
after(() => {
  resetToBaseUnitsRuntimeForTests();
  resetReferenceCalculatorRuntimeForTests();
  vault.close();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tiny, large, grouped and scientific amounts convert exactly; output contains references and unit evidence', async () => {
  for (const [amount, asset, expected] of [
    ['0.0001', 'USDC', '100'],
    ['0.000000000000000001', 'ETH', '1'],
    ['9007199254740993.000001', 'USDC', '9007199254740993000001'],
    ['9007199254740993.123456789012345678', 'LINK', '9007199254740993123456789012345678'],
    ['1,234.000001', 'USDC', '1234000001'],
    ['1e-6', 'USDC', '1'],
    ['0.10000000', 'USDC', '100000'],
    ['0', 'USDC', '0'],
  ]) {
    const source = seed(amount!);
    const result = await toBaseUnits({ amount: source, asset: asset! });
    assert.equal(valueOf(result.reference), expected);
    assert.equal(result.outputUnit, 'base_units');
    assert.equal('value' in result, false);
    assert.equal('amount' in result, false);
    const origin = getReferenceOrigin(A, result.reference)!;
    assert.equal(origin.input.amount, source);
    assert.deepEqual(origin.inputRefs, [source]);
    assert.equal(origin.output?.unit, 'base_units');
  }
  assert.equal(reads.length, 0);
});
test('unrepresentable precision, negatives, overflow, invalid numbers, guessed decimals and double conversion fail', async () => {
  for (const amount of [
    '0.0000001',
    '-1',
    '1e99999',
    'NaN',
    'Infinity',
    '0x100',
    '1,00',
    '1 + 2',
    (2n ** 256n).toString(),
  ]) {
    const n = count();
    await assert.rejects(toBaseUnits({ amount, asset: 'USDC' }), { code: 'INVALID_INPUT' });
    assert.equal(count(), n);
  }
  await assert.rejects(toBaseUnits({ amount: '1', asset: 'USDC', decimals: 18 } as never), {
    code: 'INVALID_INPUT',
  });
  const result = await toBaseUnits({ amount: '1', asset: 'USDC' });
  await assert.rejects(toBaseUnits({ amount: result.reference, asset: 'USDC' }), { code: 'INVALID_INPUT' });
});
test('verified custom decimals support zero-decimal uint256 maximum and 255-decimal smallest unit', async () => {
  decimals = 0;
  assert.equal(
    valueOf((await toBaseUnits({ amount: (2n ** 256n - 1n).toString(), asset: CUSTOM })).reference),
    (2n ** 256n - 1n).toString(),
  );
  decimals = 255;
  assert.equal(valueOf((await toBaseUnits({ amount: '1e-255', asset: CUSTOM })).reference), '1');
});
test('calculator provenance is persisted and re-evaluated exactly instead of trusting rounded intermediate results', async () => {
  const left = seed('0.1'),
    right = seed('0.2');
  configureReferenceCalculatorRuntime({
    gate,
    getHostScope: () => A,
    getOrigin: getReferenceOrigin,
    saveNumberPlaceholder: (scope, value) => seed(value, scope),
    recordOrigin: (scope, origin) => recordReferenceOrigins(scope, [origin]),
  });
  const sum = await referenceCalculator({ expression: `${left} + ${right}` });
  assert.ok('reference' in sum);
  assert.ok(getReferenceOrigin(A, sum.reference));
  assert.equal(valueOf((await toBaseUnits({ amount: sum.reference, asset: 'USDC' })).reference), '300000');
  const large = seed('9007199254740993');
  const result = await referenceCalculator({ expression: `${large} + 1` });
  assert.ok('reference' in result);
  const exact = await toBaseUnits({ amount: result.reference, asset: 'USDC' });
  assert.equal(valueOf(exact.reference), '9007199254740994000000');
  await assert.rejects(referenceCalculator({ expression: `${exact.reference} * 2` }), {
    code: 'INVALID_INPUT',
  });
  const third = await referenceCalculator({ expression: `${left} / 3` });
  assert.ok('reference' in third);
  await assert.rejects(toBaseUnits({ amount: third.reference, asset: 'USDC' }), { code: 'INVALID_INPUT' });
});
test('cyclic/non-arithmetic provenance fails and references remain scoped to the calling user and chat', async () => {
  const ref = seed('1');
  recordReferenceOrigins(A, [
    { ref, tool: 'reference_calculator', input: { expression: ref }, inputRefs: [ref] },
  ]);
  await assert.rejects(toBaseUnits({ amount: ref, asset: 'USDC' }), { code: 'INVALID_INPUT' });
  const condition = seed('1');
  recordReferenceOrigins(A, [
    { ref: condition, tool: 'reference_calculator', input: { expression: '1 < 2' }, inputRefs: [] },
  ]);
  await assert.rejects(toBaseUnits({ amount: condition, asset: 'USDC' }), { code: 'INVALID_INPUT' });
  const foreign = seed('5');
  await assert.rejects(
    callHostScope(B, () => toBaseUnits({ amount: foreign, asset: 'USDC' })),
    { code: 'REFERENCE_NOT_FOUND' },
  );
  const own = seed('0.000002', B);
  const b = await callHostScope({ ...B, walletChainId: 11155111 }, () =>
    toBaseUnits({ amount: own, asset: 'USDC' }),
  );
  assert.equal(valueOf(b.reference, B), '2');
  assert.equal(getReferenceOrigin(B, b.reference)?.input.amount, own);
});
test('custom contract metadata is checked against network/block; provenance preserves private address refs', async () => {
  const [mapping] = vault.vault.resolveMappings([
    {
      userId: A.userId,
      sessionId: A.chatSessionId,
      promptId: 'p',
      source: 'USER',
      category: 'public_address',
      normalizedValue: CUSTOM,
    },
  ]);
  const chain = seed('11155111');
  const result = await toBaseUnits({ amount: '0.0001', asset: mapping!.placeholderName, chainId: chain });
  assert.equal(valueOf(result.reference), '100');
  assert.equal(reads[0]?.blockNumber, 123n);
  assert.equal(result.asset.decimalsSource, 'onchain');
  assert.equal(getReferenceOrigin(A, result.reference)?.output?.asset.address, mapping!.placeholderName);
  rpcChain = 1;
  await assert.rejects(toBaseUnits({ amount: '1', asset: CUSTOM }), { code: 'UPSTREAM_ERROR' });
  rpcChain = 11155111;
  rpcFails = true;
  await assert.rejects(toBaseUnits({ amount: '1', asset: CUSTOM }), { code: 'UPSTREAM_ERROR' });
  rpcFails = false;
  decimals = 256;
  await assert.rejects(toBaseUnits({ amount: '1', asset: CUSTOM }), { code: 'UPSTREAM_ERROR' });
});
test('real MCP tool result feeds exact string through the reference gate into ERC-20 calldata', async () => {
  const amount = seed('9007199254740993.000001'),
    tool = tools.find((t) => t.name === 'to_base_units')!;
  const result = await tool.run(
    { amount, asset: 'USDC' },
    { _meta: { [HOST_META_KEY]: { ...A, walletChainId: 11155111 } } },
  );
  assert.equal(result.isError, undefined);
  const visible = JSON.parse((result.content[0] as { text: string }).text);
  assert.ok(!JSON.stringify(visible).includes('9007199254740993'));
  const resolved = await gate.resolveArgs(
    { parameters: ['0x2222222222222222222222222222222222222222', visible.reference] },
    A,
  );
  assert.ok(resolved.ok);
  const built = await buildSmartTxn({
    to: USDC,
    value: '0',
    function_name: 'transfer',
    input_types: ['address', 'uint256'],
    output_types: ['bool'],
    parameters: resolved.args!.parameters as string[],
    parameter_tags: ['recipient_address', 'amount_transferred'],
  });
  assert.equal(
    decodeFunctionData({ abi: erc20Abi, data: built.data as `0x${string}` }).args?.[1],
    9007199254740993000001n,
  );
  assert.equal(
    (await tool.run({ amount, asset: 'USDC', userId: 'other' }, { _meta: { [HOST_META_KEY]: A } })).isError,
    true,
  );
});
test('cancelled conversion allocates no result', async () => {
  const controller = new AbortController();
  controller.abort();
  const n = count();
  await assert.rejects(toBaseUnits({ amount: '1', asset: 'USDC' }, { signal: controller.signal }), {
    code: 'CANCELLED',
  });
  assert.equal(count(), n);
});
test('exact integer string and provenance survive encrypted DB/vault reopen', async () => {
  const result = await toBaseUnits({ amount: '9007199254740993.000001', asset: 'USDC' });
  vault.close();
  closeDatabase();
  vault = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  initDatabase({
    config,
    logger: testLogger(config),
    keyProvider: new StaticKeyProvider(),
    vault: vault.vault,
  });
  gate = createReferenceGate({ vault: vault.vault });
  configure();
  assert.equal(valueOf(result.reference), '9007199254740993000001');
  assert.equal(getReferenceOrigin(A, result.reference)?.output?.asset.decimals, 6);
});

test('asset lookup rejects non-address references without resolving or echoing their private value', async () => {
  const hidden = seed('1234567890123456789');
  await assert.rejects(toBaseUnits({ amount: '1', asset: hidden }), (error: unknown) => {
    const candidate = error as { code?: string; message?: string };
    assert.equal(candidate.code, 'INVALID_INPUT');
    assert.ok(!candidate.message?.includes('1234567890123456789'));
    return true;
  });
});
