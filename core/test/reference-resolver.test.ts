import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Category, ResolutionRow, ResolutionScope } from '../src/repositories/vault/index.js';
import {
  ReferenceResolver,
  toBaseUnits,
  type ResolutionContext,
  type ResolutionLookup,
  type TokenConfig,
} from '../src/reference-resolver.js';

const ALICE = '0x1111111111111111111111111111111111111111';
const USER_WALLET = '0xAbCdEf0000000000000000000000000000000001';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const TOKENS: TokenConfig = {
  1: { USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 }, USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 } },
  11155111: { USDC: { address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6 } },
};

const context: ResolutionContext = {
  userId: 'user-a',
  sessionId: 'session-a',
  chainId: 1,
  source: 'USER',
  account: { type: 'eoa', address: USER_WALLET },
};

let nextId = 1;
const row = (name: string, value: string, tag: Category, scope: ResolutionScope = context): ResolutionRow => ({
  id: nextId++,
  user_id: scope.userId,
  session_id: scope.sessionId,
  source: scope.source,
  source_placeholder: `<src${name}>`,
  resolved_placeholder: name,
  resolved_value: value,
  tag,
  resolver: 'test',
  created_at: 0,
});

/** In-memory stand-in for VaultRepository.findResolutions with the same scoping. */
function fakeLookup(rows: ResolutionRow[]): ResolutionLookup {
  return {
    findResolutions: (scope, names) =>
      rows.filter(
        (r) =>
          r.user_id === scope.userId &&
          r.session_id === scope.sessionId &&
          r.source === scope.source &&
          names.includes(r.resolved_placeholder),
      ),
  };
}

function resolver(rows: ResolutionRow[]) {
  return new ReferenceResolver(fakeLookup(rows), TOKENS);
}

const baseRows = () => [
  row('<Resolved1>', ALICE, 'contact_name'),
  row('<Resolved2>', '10', 'number'),
  row('<Resolved3>', '0.5', 'number'),
];

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: { code?: string }) => error.code === code);
}

test('builds a native transfer in wei', async () => {
  const intent = await resolver(baseRows()).resolve(
    { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved3>' }] },
    context,
  );
  assert.equal(intent.version, '1');
  assert.equal(intent.chainId, 1);
  assert.deepEqual(intent.account, { type: 'eoa', address: USER_WALLET.toLowerCase() });
  assert.deepEqual(intent.steps, [
    { kind: 'native_transfer', to: ALICE, value: '500000000000000000', data: '0x' },
  ]);
});

test('builds an ERC-20 transfer using decimals from token config', async () => {
  const intent = await resolver(baseRows()).resolve(
    { chainId: 1, steps: [{ kind: 'erc20_transfer', token: 'usdc', to: '<Resolved1>', amount: '<Resolved2>' }] },
    context,
  );
  const step = intent.steps[0]!;
  assert.equal(step.kind, 'erc20_transfer');
  assert.equal(step.to, USDC);
  assert.equal(step.value, '0');
  assert.equal(
    step.data,
    '0xa9059cbb' + ALICE.slice(2).padStart(64, '0') + (10_000_000).toString(16).padStart(64, '0'),
  );
  assert.match(step.data, /^0xa9059cbb[0-9a-f]{128}$/);
});

test('rejects raw values and unknown fields from the agent', async () => {
  const r = resolver(baseRows());
  await rejectsWith(
    r.resolve({ chainId: 1, steps: [{ kind: 'native_transfer', to: ALICE, amount: '<Resolved2>' }] }, context),
    'INVALID_REQUEST',
  );
  await rejectsWith(
    r.resolve({ chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '10' }] }, context),
    'INVALID_REQUEST',
  );
  await rejectsWith(
    r.resolve(
      { chainId: 1, from: ALICE, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] },
      context,
    ),
    'INVALID_REQUEST',
  );
  await rejectsWith(
    r.resolve({ chainId: 1, steps: [{ kind: 'approve', to: '<Resolved1>', amount: '<Resolved2>' }] }, context),
    'INVALID_REQUEST',
  );
});

test('rejects an invalid context', async () => {
  await rejectsWith(
    resolver(baseRows()).resolve(
      { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] },
      { ...context, userId: ' ' },
    ),
    'INVALID_CONTEXT',
  );
});

test('references from another user, session or source are not visible', async () => {
  const request = { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] };
  for (const scope of [
    { ...context, userId: 'user-b' },
    { ...context, sessionId: 'session-b' },
    { ...context, source: 'EXTERNAL' as const },
  ]) {
    const rows = [row('<Resolved1>', ALICE, 'contact_name', scope), row('<Resolved2>', '1', 'number', scope)];
    await rejectsWith(resolver(rows).resolve(request, context), 'REFERENCE_NOT_FOUND');
  }
});

test('rejects a reference used in the wrong field', async () => {
  await rejectsWith(
    resolver(baseRows()).resolve(
      { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved2>', amount: '<Resolved1>' }] },
      context,
    ),
    'REFERENCE_CATEGORY_MISMATCH',
  );
});

test('rejects bad resolved recipients', async () => {
  const request = { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved9>', amount: '<Resolved2>' }] };
  await rejectsWith(
    resolver([...baseRows(), row('<Resolved9>', 'not-an-address', 'public_address')]).resolve(request, context),
    'RESOLVED_VALUE_INVALID',
  );
  await rejectsWith(
    resolver([...baseRows(), row('<Resolved9>', `0x${'0'.repeat(40)}`, 'public_address')]).resolve(request, context),
    'RECIPIENT_ZERO_ADDRESS',
  );
});

test('rejects tokens not configured for the chain', async () => {
  const r = resolver(baseRows());
  await rejectsWith(
    r.resolve({ chainId: 1, steps: [{ kind: 'erc20_transfer', token: 'SHIB', to: '<Resolved1>', amount: '<Resolved2>' }] }, context),
    'TOKEN_NOT_SUPPORTED',
  );
  // USDT is configured on mainnet only.
  await rejectsWith(
    r.resolve(
      { chainId: 11155111, steps: [{ kind: 'erc20_transfer', token: 'USDT', to: '<Resolved1>', amount: '<Resolved2>' }] },
      { ...context, chainId: 11155111 },
    ),
    'TOKEN_NOT_SUPPORTED',
  );
});

test('surfaces lookup failures with a stable code', async () => {
  const failing = new ReferenceResolver({ findResolutions: () => { throw new Error('db down'); } }, TOKENS);
  await rejectsWith(
    failing.resolve({ chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] }, context),
    'REFERENCE_LOOKUP_FAILED',
  );
});

test('toBaseUnits converts exactly and rejects unsafe amounts', () => {
  assert.equal(toBaseUnits('10', 6), 10_000_000n);
  assert.equal(toBaseUnits('1.500000', 6), 1_500_000n);
  assert.equal(toBaseUnits('0.000001', 6), 1n);
  assert.throws(() => toBaseUnits('0.0000001', 6), { code: 'AMOUNT_PRECISION_EXCEEDED' });
  assert.throws(() => toBaseUnits('0', 6), { code: 'AMOUNT_NOT_POSITIVE' });
  assert.throws(() => toBaseUnits('0.000', 6), { code: 'AMOUNT_NOT_POSITIVE' });
  for (const bad of ['-1', '1e6', '1,000', '01', '.5', '5.', ' 5', '0x10', '']) {
    assert.throws(() => toBaseUnits(bad, 6), { code: 'AMOUNT_INVALID' }, bad);
  }
  assert.throws(() => toBaseUnits('1' + '0'.repeat(78), 0), { code: 'AMOUNT_OUT_OF_RANGE' });
});

test('rejects a chain other than the one the session signed in on', async () => {
  await rejectsWith(
    resolver(baseRows()).resolve(
      { chainId: 11155111, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] },
      context,
    ),
    'CHAIN_MISMATCH',
  );
});

test('rejects a placeholder that maps to two values', async () => {
  await rejectsWith(
    resolver([...baseRows(), row('<Resolved1>', `0x${'2'.repeat(40)}`, 'public_address')]).resolve(
      { chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount: '<Resolved2>' }] },
      context,
    ),
    'REFERENCE_AMBIGUOUS',
  );
});

test('requestId is stable for the same request and differs otherwise', async () => {
  const r = resolver(baseRows());
  const req = (amount: string) => ({ chainId: 1, steps: [{ kind: 'native_transfer', to: '<Resolved1>', amount }] });
  const a = await r.resolve(req('<Resolved2>'), context);
  const b = await r.resolve(req('<Resolved2>'), context);
  const c = await r.resolve(req('<Resolved3>'), context);
  const d = await r.resolve(req('<Resolved2>'), { ...context, sessionId: 'session-a2' }).catch(() => null);
  assert.equal(a.requestId, b.requestId);
  assert.notEqual(a.requestId, c.requestId);
  assert.match(a.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(d, null); // other session can't even see the references
});
