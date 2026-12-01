import { renderToStaticMarkup } from 'react-dom/server';
import { encodeFunctionData, erc20Abi, maxUint256, parseAbi } from 'viem';
import { expect, test, vi } from 'vitest';

import { ExecutionPanel } from '../ExecutionPanel.js';
import { TransactionSteps } from '../TransactionSteps.js';
import { compactAmount, describeRequest } from '../transaction.js';
import type { Ticket, TicketUpdate, TransactionRequest } from '../types.js';

const panel = vi.hoisted(() => ({ update: undefined as TicketUpdate | undefined, address: '' }));
vi.mock('../../wallet/wagmi', () => ({ wagmiConfig: undefined }));
vi.mock('wagmi', () => ({
  useConnection: () => ({ address: panel.address }),
  useConnectors: () => [],
  useConnect: () => ({}),
  usePublicClient: () => undefined,
  useSendTransaction: () => ({}),
  useSwitchChain: () => ({}),
}));
vi.mock('../useTicket.js', () => ({ useTicket: () => ({ update: panel.update, connected: true }) }));

const from = '0x1000000000000000000000000000000000000001';
const recipient = '0x2000000000000000000000000000000000000002';
const contract = '0x3000000000000000000000000000000000000003';
const base: TransactionRequest = { stepIndex: 1, chainId: 1, from, to: recipient, value: '0', data: '0x' };
const effect = { token: contract, symbol: 'TEST', decimals: 6, change: '-2000000' };
const emitted = { token: contract, from, to: recipient, value: '1900000' };
const simulated = {
  step: 1, kind: 'native_transfer', status: 'success', reasonCode: null, gasUsed: '21000',
  gasCost: '21000', maxGasCost: '42000', nativeChange: '-21000', tokenChanges: [],
};
const ticket: Ticket = {
  id: 'ticket', requestId: 'request', intentHash: '0x01', chainId: 1,
  account: { type: 'eoa', address: from }, status: 'executing', transactionRequests: [
    { ...base, value: '1000000000000000000' },
    { ...base, stepIndex: 2, to: contract, data: encodeFunctionData({
      abi: erc20Abi, functionName: 'transfer', args: [recipient, 2000000n],
    }) },
    { ...base, stepIndex: 3, to: contract, data: '0x12345678' },
  ],
  simulation: {
    originalOutcomes: [
      { step: 1, status: 'success', reasonCode: null, executableStep: 1 },
      { step: 2, status: 'rejected', reasonCode: 'not_enough_eth', executableStep: null },
      { step: 3, status: 'success', reasonCode: null, executableStep: 2 },
      { step: 4, status: 'success', reasonCode: null, executableStep: 3 },
    ],
    simulation: {
      chainId: 1, blockNumber: '100', steps: 3, allSucceeded: true, failedStep: null,
      balanceChangesExplained: true, notices: [],
    },
    steps: [
      simulated,
      { ...simulated, step: 2, kind: 'erc20_transfer', tokenChanges: [effect] },
      { ...simulated, step: 3, kind: 'contract_call' },
    ],
    total: { nativeChange: '-63000', gasCost: '63000', maxGasCost: '126000', tokenChanges: [effect] },
  },
  stepCount: 3, executedSteps: 1, reasonCode: null, createdAt: 0, expiresAt: 0, updatedAt: 0,
};

test('reviews native, token and contract requests in expandable cards with executable step mapping', () => {
  const html = renderToStaticMarkup(<TransactionSteps ticket={ticket} records={[{ stepIndex: 1, status: 'confirmed', txHash: null, blockNumber: '12', nonce: 1, reasonCode: null }]} />);
  expect(html.match(/<details class="transaction-step"/g)).toHaveLength(3);
  expect(html).toContain('Send 1 ETH');
  expect(html).toContain('Token recipient');
  expect(html).toContain('Contract destination');
  expect(html).toContain(contract);
  expect(html).toContain('0x12345678');
  expect(html).toContain('Contract call');
  expect(html).toContain('aria-label="Copy calldata"');
  expect(html).not.toMatch(/<details[^>]*\sopen/);
  expect(html).not.toContain('-2 TEST');
  expect(html).toContain('Original step 3');
  expect(html).toContain('Original step 4');
  expect(html).toContain('Confirmed');
  expect(html).toContain('Not sent yet');
  expect(html).not.toContain('Asset movements reported by logs');
});

test('shows simulated and mined failures separately without showing failed effects as wallet changes', () => {
  const summary = ticket.simulation!;
  const html = renderToStaticMarkup(<TransactionSteps
    ticket={{
      ...ticket, transactionRequests: [ticket.transactionRequests[0]!],
      simulation: { ...summary, steps: [{
        ...simulated, status: 'reverted', reasonCode: 'contract_refused', tokenChanges: [effect], transfers: [emitted],
      }] },
    }}
    records={[{ stepIndex: 1, status: 'reverted', txHash: null, blockNumber: '101', nonce: 0, reasonCode: 'tx_reverted' }]}
  />);
  expect(html).toContain('Simulated revert');
  expect(html).toMatch(/<\/details>\s*<p class="warn step-status">contract_refused/);
  expect(html).toContain('Reverted on chain');
  expect(html).not.toContain('Observed wallet change');
  expect(html).not.toContain('-2 TEST');
  expect(html).not.toContain('Asset movements reported by logs');
});

test('shows ordered native and ERC-20 movements in the matching cards with known metadata only', () => {
  const summary = ticket.simulation!;
  const html = renderToStaticMarkup(<TransactionSteps
    ticket={{
      ...ticket,
      simulation: { ...summary, steps: [
        { ...summary.steps[0]!, transfers: [{ kind: 'native', from, to: recipient, value: '750000000000000000' }] },
        { ...summary.steps[1]!, transfers: [emitted, emitted] },
        { ...summary.steps[2]!, transfers: [{ ...emitted, token: recipient, value: '42' }] },
      ] },
    }}
    records={[]}
  />);
  const [, nativeCard, tokenCard, contractCard] = html.split(/<li value="[123]">/);
  expect(nativeCard).toContain('0.75 ETH');
  expect(nativeCard).toContain('(native)');
  expect(tokenCard).toContain('Asset movements reported by logs');
  expect(tokenCard).toContain('1.9 TEST');
  expect(tokenCard).toContain('external recipient');
  expect(tokenCard?.match(/1\.9 TEST/g)).toHaveLength(1);
  expect(tokenCard).toContain('×2');
  expect(tokenCard).toContain('1900000 base units');
  expect(tokenCard).toContain(emitted.from);
  expect(tokenCard).toContain(emitted.to);
  expect(tokenCard).toContain(emitted.token);
  expect(contractCard).toContain('42 base units');
  expect(contractCard).not.toContain('TEST');
});

test('deduplicates a simple transfer while keeping the legacy system log in technical details', () => {
  const native = ticket.transactionRequests[0]!;
  const html = renderToStaticMarkup(<TransactionSteps
    ticket={{
      ...ticket,
      transactionRequests: [native],
      simulation: { ...ticket.simulation!, steps: [{
        ...simulated, transfers: [{
          ...emitted, token: '0xfffffffffffffffffffffffffffffffffffffffe', value: native.value,
        }],
      }] },
    }}
    records={[]}
  />);
  expect(html).toContain('Send 1 ETH');
  expect(html).not.toContain('Asset movements reported by logs');
  expect(html).toContain('1000000000000000000 wei');
  expect(html).not.toContain('0xfffffffffffffffffffffffffffffffffffffffe');
});

test('shows readable request precision with the exact amount in collapsed details', () => {
  const native = { ...ticket.transactionRequests[0]!, value: '1123456789012345678' };
  const html = renderToStaticMarkup(<TransactionSteps ticket={{ ...ticket, transactionRequests: [native] }} records={[]} />);
  expect(html).toContain('≈ 1.123457 ETH');
  expect(html).toMatch(/<details class="muted step-technical"><summary>Technical details<\/summary>.*1\.123456789012345678 ETH/);
});

test('keeps a single ERC-20 request and its matching log from repeating the same summary row', () => {
  const request = { ...ticket.transactionRequests[1]!, stepIndex: 1 };
  const summary = ticket.simulation!;
  const html = renderToStaticMarkup(<TransactionSteps
    ticket={{ ...ticket, transactionRequests: [request], simulation: {
      ...summary, steps: [{ ...summary.steps[1]!, step: 1, transfers: [{ ...emitted, value: '2000000' }] }],
    } }}
    records={[]}
  />);
  expect(html).toContain('Send 2 TEST');
  expect(html).not.toContain('Asset movements reported by logs');
  expect(html).toContain('2000000 base units');
});

test('puts totals and expiry in the overview, groups warnings, and disables signing on mismatch', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  panel.address = recipient;
  const simulation = ticket.simulation!;
  panel.update = { ticket: {
    ...ticket, status: 'awaiting_approval', expiresAt: 5400000,
    simulation: {
      ...simulation,
      simulation: {
        ...simulation.simulation, balanceChangesExplained: false,
        notices: ['token_balance_unavailable', 'balance_changes_unexplained', 'eth_change_unexplained'],
      },
    },
  }, steps: [] };
  try {
    const html = renderToStaticMarkup(<ExecutionPanel api={{} as never} client={{} as never} ticketId={ticket.id} />);
    expect(html).toMatch(/<header class="tx-card-header".*Expires in.*1h 30m.*Estimated network fee.*Estimated total.*<\/header>/);
    expect(html).toContain('<details class="notice warn review-warnings"><summary>Balance verification incomplete</summary>');
    expect(html).toContain('couldn’t read one of your token balances');
    expect(html).toContain('ETH would change by a different amount than expected');
    expect(html).toContain('token_balance_unavailable, balance_changes_unexplained, eth_change_unexplained');
    expect(html).toContain('Switch to the signing wallet to continue');
    expect(html).toMatch(/<button[^>]+disabled[^>]*>Open wallet to sign/);
    expect(html).toContain('aria-label="Copy signing wallet address"');
  } finally {
    now.mockRestore();
  }
});

test('renders approval and transferFrom distinctly', () => {
  const approval = { ...base, to: contract, data: encodeFunctionData({
    abi: erc20Abi, functionName: 'approve', args: [recipient, maxUint256],
  }) };
  const transferFrom = { ...base, stepIndex: 2, to: contract, data: encodeFunctionData({
    abi: erc20Abi, functionName: 'transferFrom', args: [from, recipient, 1000000n],
  }) };
  const html = renderToStaticMarkup(<TransactionSteps ticket={{
    ...ticket, transactionRequests: [approval, transferFrom],
  }} records={[]} />);
  expect(html).toContain('Set TEST allowance to unlimited for');
  expect(html).toContain('Exact allowance');
  expect(html).toContain('Copy spender address');
  expect(html).toContain('Transfer 1 TEST from');
  expect(html).toContain('Copy token owner address');
});

test('decodes WETH only for the verified deployment and canonical calldata', () => {
  const weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
  const abi = parseAbi(['function deposit() payable', 'function withdraw(uint256)']);
  const deposit = { ...base, to: weth, data: encodeFunctionData({ abi, functionName: 'deposit' }), value: '1000000000000000000' };
  const withdrawal = { ...base, stepIndex: 2, to: weth, data: encodeFunctionData({ abi, functionName: 'withdraw', args: [500000000000000000n] }) };
  const html = renderToStaticMarkup(<TransactionSteps ticket={{ ...ticket, transactionRequests: [deposit, withdrawal] }} records={[]} />);
  expect(html).toContain('Wrap 1 ETH into WETH');
  expect(html).toContain('Unwrap 0.5 WETH into ETH');
  expect(describeRequest({ ...deposit, to: contract }, null).kind).toBe('contract_call');
  expect(describeRequest({ ...deposit, chainId: 11155111 }, null).kind).toBe('contract_call');
  expect(describeRequest({ ...withdrawal, data: `${withdrawal.data}00` }, null).kind).toBe('contract_call');
  const transfer = ticket.transactionRequests[1]!;
  expect(describeRequest({ ...transfer, data: `${transfer.data}00` }, null).kind).toBe('contract_call');
});

test('rounds large, signed and very small amounts without losing precision', () => {
  expect(compactAmount('999999999999999999.9999995 ETH')).toBe('≈ 1000000000000000000 ETH');
  expect(compactAmount('-1.1234565 ETH')).toBe('≈ -1.123457 ETH');
  expect(compactAmount('0.00000000012355 ETH')).toBe('≈ 1.24e-10 ETH');
  expect(compactAmount('0.00000000009995 ETH')).toBe('≈ 1e-10 ETH');
  expect(compactAmount('1234.56 ETH')).toBe('1234.56 ETH');
});

test.each(['rejected', 'expired', 'succeeded'] as const)('shows %s tickets without signing instructions', (status) => {
  panel.address = recipient;
  panel.update = { ticket: { ...ticket, status }, steps: [] };
  const html = renderToStaticMarkup(<ExecutionPanel api={{} as never} client={{} as never} ticketId={ticket.id} />);
  expect(html).toContain('Transaction details');
  expect(html).not.toMatch(/Open wallet to sign|Continue sending|Switch to the signing wallet|No browser wallet found/);
});

test('treats contract recipients as informational only for intentional contract-only batches', () => {
  const simulation = ticket.simulation!;
  panel.update = { ticket: { ...ticket, simulation: {
    ...simulation,
    simulation: { ...simulation.simulation, notices: ['recipient_is_contract', 'recipient_is_delegated'] },
    steps: [simulation.steps[2]!],
  } }, steps: [] };
  const render = () => renderToStaticMarkup(<ExecutionPanel api={{} as never} client={{} as never} ticketId={ticket.id} />);
  expect(render()).toContain('This request calls a smart contract.');
  expect(render()).toContain('a wallet that runs code when it receives funds');
  panel.update = { ...panel.update, ticket: { ...panel.update.ticket, simulation: {
    ...panel.update.ticket.simulation!, steps: simulation.steps,
  } } };
  expect(render()).toContain('The receiver is a smart contract');
  expect(render()).not.toContain('This request calls a smart contract.');
});


test('swap review decodes the real token quantities and shows its confirmation dependency', () => {
  const tokenIn = '0x1111111111111111111111111111111111111111';
  const tokenOut = '0x2222222222222222222222222222222222222222';
  const abi = parseAbi(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)']);
  const request = { ...ticket.transactionRequests[0]!, stepIndex: 2, value: '0', dependsOn: [1],
    data: encodeFunctionData({ abi, functionName: 'exactInputSingle', args: [{ tokenIn, tokenOut, fee: 3000, recipient: ticket.account.address as `0x${string}`, amountIn: 1000000n, amountOutMinimum: 9950n, sqrtPriceLimitX96: 0n }] }) };
  const description = describeRequest(request, null);
  expect(description.kind).toBe('token_swap');
  if (description.kind !== 'token_swap') throw new Error('swap not decoded');
  expect(description.amount).toBe('1000000 units');
  expect(description.minimumOutput).toBe('9950 units');
  const html = renderToStaticMarkup(<TransactionSteps ticket={{ ...ticket, transactionRequests: [request] }} records={[]} />);
  expect(html).toContain('Swap');
  expect(html).toContain('9950 units');
  expect(html).toContain('Waits for confirmation of step');
});
