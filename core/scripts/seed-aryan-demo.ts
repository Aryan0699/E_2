/**
 * Deterministic, idempotent demo-data seeding script for user "aryan".
 *
 * Uses existing database schemas and repositories only (no schema changes).
 * All seeded records use deterministic IDs prefixed with `demo-aryan-` so
 * `--reset` cleanly removes only the records created by this script.
 *
 * Synthetic historical transactions intentionally leave `tx_hash`, `block_number`,
 * and `nonce` as NULL and tag `final_json.syntheticDemo = true` so they are
 * never confused with genuine blockchain-verified transactions.
 *
 * Usage:
 *   node --env-file-if-exists=.env --import tsx scripts/seed-aryan-demo.ts
 *   node --env-file-if-exists=.env --import tsx scripts/seed-aryan-demo.ts --reset
 */
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { getConfig } from '../src/config/env.js';
import { createVaultContainer } from '../src/container.js';
import { closeDatabase, execute, initDatabase, query, transaction } from '../src/db/index.js';
import { getLogger } from '../src/logger/logger.js';
import { userPolicyStore } from '../src/repositories/user-policy.repository.js';

const USER_ID = 'cf02266c-6316-4be1-8819-28a293a67149';
const WALLET = '0x3d9a8a263e0258dc9640a7557c21cbc8a370a909';
const CHAIN_ID = 11155111; // Ethereum Sepolia

// Sepolia token & router addresses from core/src/tokens & swap config
const USDC_SEPOLIA = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const WETH_SEPOLIA = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
const SWAP_ROUTER_02 = '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E';

const SWAP_ABI = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
]);

const CONTACTS: ReadonlyArray<{ name: string; address: string; blocked?: boolean }> = [
  { name: 'Alice', address: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' },
  { name: 'Charlie', address: '0x90f79bf6eb2c4f870365e785982e1f101e93b906' },
  { name: 'Dev Team', address: '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65' },
  { name: 'Hosting Services', address: '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc' },
  { name: 'Treasury', address: '0x976ea74026e72cd55542b24545bc0b5b04523b16' },
  { name: 'Bob', address: '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', blocked: true },
];

const DEMO_PREFIX = 'demo-aryan-';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const ANCHOR_MS = Date.now();

function deterministicHash(seed: string): string {
  return '0x' + crypto.createHash('sha256').update(seed).digest('hex');
}

function daysAgo(days: number, hourOffset = 10, minOffset = 15): number {
  const base = ANCHOR_MS - days * DAY_MS;
  return base - (base % DAY_MS) + hourOffset * HOUR_MS + minOffset * 60_000;
}

function encodeErc20Transfer(to: `0x${string}`, amount: bigint): `0x${string}` {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
}

function encodeErc20Approve(spender: `0x${string}`, amount: bigint): `0x${string}` {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}

function encodeSwap(tokenIn: `0x${string}`, tokenOut: `0x${string}`, amountIn: bigint, minOut: bigint): `0x${string}` {
  return encodeFunctionData({
    abi: SWAP_ABI,
    functionName: 'exactInputSingle',
    args: [{
      tokenIn,
      tokenOut,
      fee: 3000,
      recipient: WALLET as `0x${string}`,
      amountIn,
      amountOutMinimum: minOut,
      sqrtPriceLimitX96: 0n,
    }],
  });
}

interface ChatSpec {
  readonly id: string;
  readonly title: string;
  readonly daysAgo: number;
  readonly turns: ReadonlyArray<{ user: string; assistant: string }>;
}

const CHATS: readonly ChatSpec[] = [
  {
    id: `${DEMO_PREFIX}chat-01`,
    title: 'Check Sepolia ETH and USDC balances',
    daysAgo: 29,
    turns: [
      {
        user: 'What are my current ETH, USDC, and WETH balances on Sepolia?',
        assistant: 'On Ethereum Sepolia (`0x3d9a...a909`), your wallet holds **0.4820 ETH**, **125.50 USDC**, and **0.0450 WETH**.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-02`,
    title: 'Send 0.005 ETH to Alice',
    daysAgo: 27,
    turns: [
      {
        user: 'Send 0.005 ETH to Alice on Sepolia',
        assistant: 'Resolved **Alice** to `0x7099...79c8`. Policy checks and Anvil fork simulation passed (estimated gas: 21,000). Transaction proposal is ready for your wallet signature.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-03`,
    title: 'Transfer ETH to charlie.eth via ENS',
    daysAgo: 25,
    turns: [
      {
        user: 'Send 0.004 ETH to charlie.eth',
        assistant: 'Resolved ENS name **charlie.eth** to `0x90f7...b906`. Policy and fork simulation succeeded. Ready for manual approval in Activity.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-04`,
    title: 'Split team expense to Dev Team and Hosting',
    daysAgo: 23,
    turns: [
      {
        user: 'Pay 0.006 ETH to Dev Team and 0.004 ETH to Hosting Services',
        assistant: 'Built a 2-step batch:\n- Step 1: 0.006 ETH → **Dev Team** (`0x15d3...6a65`)\n- Step 2: 0.004 ETH → **Hosting Services** (`0x9965...a4dc`)\nBoth steps passed policy and fork simulation. Ready for wallet review.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-05`,
    title: 'Swap 0.008 ETH for USDC on Uniswap V3',
    daysAgo: 21,
    turns: [
      {
        user: 'Swap 0.008 ETH for USDC with 0.5% slippage',
        assistant: 'Quoted Uniswap V3 `exactInputSingle` on Sepolia: **0.008 ETH → ~24.80 USDC** (minimum output enforced: 24.67 USDC, slippage 50 bps). Simulation passed and handed off to your wallet.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-06`,
    title: 'Swap 20 USDC to WETH',
    daysAgo: 19,
    turns: [
      {
        user: 'Swap 20 USDC to WETH on Sepolia',
        assistant: 'Built a 2-step swap plan:\n1. Approve `20 USDC` for Uniswap V3 SwapRouter02\n2. Swap `20 USDC → ~0.0064 WETH` (50 bps slippage)\nBoth steps passed simulation and are ready for wallet confirmation.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-07`,
    title: 'Check ETH and USDC fiat prices',
    daysAgo: 17,
    turns: [
      {
        user: 'What is the current ETH price in USD and how much is 0.01 ETH?',
        assistant: 'ETH is currently **$3,100.00 USD** and USDC is **$1.00 USD**. At this rate, **0.01 ETH** is approximately **$31.00 USD**.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-08`,
    title: 'Simulate transfer to Treasury without sending',
    daysAgo: 15,
    turns: [
      {
        user: 'Simulate sending 0.009 ETH to Treasury without creating a wallet prompt',
        assistant: 'Dry-run simulation completed on a private Sepolia fork. No wallet ticket was created. Net balance change: `-0.009025 ETH` (including estimated gas).',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-09`,
    title: 'Blocked: 0.05 ETH exceeds per-tx limit',
    daysAgo: 13,
    turns: [
      {
        user: 'Send 0.05 ETH to Alice',
        assistant: 'Blocked by your wallet policy: **0.05 ETH** exceeds your configured per-transaction limit of **0.01 ETH** on Ethereum Sepolia. No transaction was queued.',
      },
      {
        user: 'Okay, send 0.008 ETH to Alice instead',
        assistant: 'Built and simulated **0.008 ETH → Alice** (`0x7099...79c8`). Within your 0.01 ETH per-transfer cap. Ready for wallet approval.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-10`,
    title: 'Blocked recipient check for Bob',
    daysAgo: 11,
    turns: [
      {
        user: 'Send 0.003 ETH to Bob',
        assistant: 'Refused by policy: **Bob** (`0x3c44...93bc`) is on your Phonebook **Blocked Recipients** list. You can manage blocked addresses on the Phonebook page.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-11`,
    title: 'Verify recent Dev Team transfer status',
    daysAgo: 9,
    turns: [
      {
        user: 'Did my last transfer to Dev Team go through?',
        assistant: 'Your recent **0.006 ETH** transfer to **Dev Team** (`0x15d3...6a65`) is recorded as **Confirmed** in Activity.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-12`,
    title: 'Generate and analyze EscrowVault contract',
    daysAgo: 8,
    turns: [
      {
        user: 'Generate an Escrow contract where the buyer deposits ETH and can release or refund after a deadline',
        assistant: 'Generated `EscrowVault.sol` with OpenZeppelin `ReentrancyGuard`, compiled with `solc 0.8.24`, and ran static security analysis (0 high-severity issues). Would you like to simulate deployment?',
      },
      {
        user: 'Yes, simulate deployment only',
        assistant: 'Dry-run deployment simulation succeeded on the private Sepolia fork (estimated gas: 412,350). Nothing has been broadcast.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-13`,
    title: 'Pay Hosting Services from PDF invoice',
    daysAgo: 6,
    turns: [
      {
        user: 'Pay the attached hosting_invoice_nov.pdf to Hosting Services (0.007 ETH)',
        assistant: 'Extracted invoice total (**0.007 ETH**) and matched recipient **Hosting Services** (`0x9965...a4dc`). Policy and simulation passed; awaiting your wallet signature.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-14`,
    title: 'Pay contractor from receipt screenshot',
    daysAgo: 5,
    turns: [
      {
        user: 'Send 15 USDC to Charlie based on this payment screenshot',
        assistant: 'OCR extracted **15 USDC** for **Charlie** (`0x90f7...b906`). Built ERC-20 `transfer` and passed Sepolia fork simulation. Ready for manual approval.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-15`,
    title: 'Check and revoke old Uniswap allowance',
    daysAgo: 4,
    turns: [
      {
        user: 'Check my USDC allowance for Uniswap SwapRouter02 and set it to 0',
        assistant: 'Current allowance is `20 USDC`. Built `approve(SwapRouter02, 0)` on Sepolia USDC and verified simulation. Ready for your signature.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-16`,
    title: 'Batch payroll to Alice, Charlie, and Dev Team',
    daysAgo: 2,
    turns: [
      {
        user: 'Send 0.005 ETH to Alice, 0.004 ETH to Charlie, and 0.006 ETH to Dev Team',
        assistant: 'All 3 transfers passed policy and Anvil fork simulation in order. Ready for step-by-step confirmation in your wallet.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-17`,
    title: 'USDC transfer to Treasury reserve',
    daysAgo: 1,
    turns: [
      {
        user: 'Transfer 25 USDC to Treasury on Sepolia',
        assistant: 'Built ERC-20 `transfer(Treasury, 25 USDC)` (`0x976e...3b16`). Policy checks and simulation succeeded. Ready in Activity.',
      },
    ],
  },
  {
    id: `${DEMO_PREFIX}chat-18`,
    title: 'Verify daily spending headroom',
    daysAgo: 0,
    turns: [
      {
        user: 'How much daily ETH spending limit do I have left today?',
        assistant: 'Your daily limit on Sepolia is **0.10 ETH** and your per-transaction cap is **0.01 ETH**. You have ample daily and monthly headroom remaining.',
      },
    ],
  },
];

function resetSeededData(): void {
  transaction(() => {
    const refRows = query<{ execution_id: string; trxn_id: string }>(
      `SELECT execution_id, trxn_id FROM execution_trxn_reference WHERE user_id = ? AND execution_id LIKE ?`,
      [USER_ID, `${DEMO_PREFIX}%`],
    );
    const trxnIds = [...new Set(refRows.map((r) => r.trxn_id))];

    execute(`DELETE FROM execution_trxn_reference WHERE user_id = ? AND execution_id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`]);
    for (const id of trxnIds) {
      execute(`DELETE FROM trxn_status WHERE id = ?`, [id]);
    }
    execute(`DELETE FROM ticket_titles WHERE user_id = ? AND ticket_id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`]);
    execute(`DELETE FROM transaction_attempts WHERE user_id = ? AND id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`]);
    execute(`DELETE FROM simulation_results WHERE user_id = ? AND id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`]);
    execute(`DELETE FROM agent_messages WHERE session_id LIKE ?`, [`${DEMO_PREFIX}%`]);
    execute(`DELETE FROM agent_sessions WHERE user_id = ? AND id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`]);
    for (const c of CONTACTS) {
      execute(`DELETE FROM phonebook_contacts WHERE user_id = ? AND name = ?`, [USER_ID, c.name]);
      if (c.blocked) {
        execute(`DELETE FROM phonebook_blocked WHERE user_id = ? AND wallet_id = ? AND blocked_address = ?`, [
          USER_ID,
          WALLET,
          c.address.toLowerCase(),
        ]);
      }
    }
  });
}

function seedAll(): void {
  transaction(() => {
    // 1. Phonebook contacts + blocked recipient
    for (let i = 0; i < CONTACTS.length; i++) {
      const c = CONTACTS[i]!;
      const ts = daysAgo(30 - i, 9, 0);
      execute(
        `INSERT INTO phonebook_contacts (user_id, name, address, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, name) DO UPDATE SET address = excluded.address, updated_at = excluded.updated_at`,
        [USER_ID, c.name, c.address.toLowerCase(), ts, ts],
      );
      if (c.blocked) {
        execute(
          `INSERT INTO phonebook_blocked (user_id, wallet_id, blocked_address, name)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, wallet_id, blocked_address) DO UPDATE SET name = excluded.name`,
          [USER_ID, WALLET, c.address.toLowerCase(), c.name],
        );
      }
    }

    // 2. User Policy for Aryan (Sepolia only, 0.01 / 0.1 / 1 ETH, Manual approval)
    userPolicyStore.update(USER_ID, WALLET, () => ({
      version: '1',
      supportedOperations: ['native_transfer', 'erc20_transfer', 'contract_call'],
      allowedChains: [CHAIN_ID],
      customChains: [],
      maximumTransactionAmounts: [{ chainId: CHAIN_ID, asset: 'native', amount: '10000000000000000' }],
      maximumPromptAmounts: [{ chainId: CHAIN_ID, asset: 'native', amount: '20000000000000000' }],
      maximumGasCosts: [{ chainId: CHAIN_ID, amount: '30000000000000000' }],
      dailySpendingLimits: [{ chainId: CHAIN_ID, asset: 'native', amount: '100000000000000000' }],
      monthlySpendingLimits: [{ chainId: CHAIN_ID, asset: 'native', amount: '1000000000000000000' }],
      autopay: { enabled: false, maximumTransactionAmount: '0' },
    }));

    // 3. Chat Sessions & Messages (18 conversations over 30 days)
    for (const chat of CHATS) {
      const baseTs = daysAgo(chat.daysAgo, 10, 0);
      const lastTs = baseTs + chat.turns.length * 120_000;
      execute(
        `INSERT INTO agent_sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [chat.id, USER_ID, chat.title, baseTs, lastTs],
      );
      chat.turns.forEach((turn, idx) => {
        const uTs = baseTs + idx * 120_000;
        const aTs = uTs + 15_000;
        execute(
          `INSERT INTO agent_messages (session_id, role, content, created_at) VALUES (?, 'user', ?, ?)`,
          [chat.id, turn.user, uTs],
        );
        execute(
          `INSERT INTO agent_messages (session_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)`,
          [chat.id, turn.assistant, aTs],
        );
      });
    }

    // 4. Historical Transaction Tickets (72 tickets across 30 days)
    // Keep day 0 confirmed native ETH <= 0.02 ETH and total confirmed ETH <= 0.45 ETH
    // so live demo transactions stay well below daily (0.1) and monthly (1.0) caps.
    const recipientCycle = CONTACTS.filter((c) => !c.blocked);
    const ethAmounts = ['0.0015', '0.0025', '0.004', '0.005', '0.006', '0.0075', '0.008', '0.009'];
    const usdcAmounts = [5_000_000n, 10_000_000n, 15_000_000n, 20_000_000n, 25_000_000n];

    let txCounter = 0;
    for (let day = 29; day >= 0; day--) {
      const countForDay = day === 0 ? 1 : (day % 5 === 0 ? 3 : 2);
      for (let slot = 0; slot < countForDay; slot++) {
        txCounter++;
        const idNum = String(txCounter).padStart(2, '0');
        const ticketId = `${DEMO_PREFIX}tx-${idNum}`;
        const requestId = `${DEMO_PREFIX}req-${idNum}`;
        const ts = daysAgo(day, 9 + slot * 4, (txCounter * 7) % 55);

        // Link selected transactions to matching chat sessions
        const linkedChat = CHATS.find((c) => c.daysAgo === day)?.id ?? CHATS[txCounter % CHATS.length]!.id;
        const rec = recipientCycle[txCounter % recipientCycle.length]!;

        // Determine lifecycle state (mostly confirmed, plus declined, expired, failed)
        let execStatus: 'succeeded' | 'rejected' | 'expired' | 'failed' = 'succeeded';
        let stepStatus: 'confirmed' | 'skipped' | 'prepared' | 'reverted' = 'confirmed';
        let reasonCode: string | null = null;
        if (day > 0) {
          if (txCounter % 11 === 0) {
            execStatus = 'rejected';
            stepStatus = 'skipped';
            reasonCode = 'USER_REJECTED';
          } else if (txCounter % 14 === 0) {
            execStatus = 'expired';
            stepStatus = 'prepared';
            reasonCode = 'TICKET_EXPIRED';
          } else if (txCounter % 19 === 0) {
            execStatus = 'failed';
            stepStatus = 'reverted';
            reasonCode = 'EXECUTION_REVERTED';
          }
        }

        // Mix of transaction types
        const kindMod = txCounter % 6;
        let title = '';
        const stepsSpec: Array<{
          kind: string;
          to: string;
          value: string;
          data: string;
          assetSymbol: string;
          amountChange: string;
          gasUsed: number;
          gasFeeWei: string;
        }> = [];

        if (kindMod === 0 || kindMod === 1) {
          // Native ETH transfer
          const ethStr = ethAmounts[txCounter % ethAmounts.length]!;
          const wei = BigInt(Math.round(Number(ethStr) * 1e18));
          const gasUsed = 21_000;
          const gasFee = BigInt(gasUsed) * 1_500_000_000n;
          title = `Send ${ethStr} ETH to ${rec.name}`;
          stepsSpec.push({
            kind: 'native_transfer',
            to: rec.address.toLowerCase(),
            value: wei.toString(),
            data: '0x',
            assetSymbol: 'ETH',
            amountChange: (-(wei + gasFee)).toString(),
            gasUsed,
            gasFeeWei: gasFee.toString(),
          });
        } else if (kindMod === 2) {
          // ERC-20 USDC transfer
          const amt = usdcAmounts[txCounter % usdcAmounts.length]!;
          const gasUsed = 54_200;
          const gasFee = BigInt(gasUsed) * 1_600_000_000n;
          title = `Send ${Number(amt) / 1e6} USDC to ${rec.name}`;
          stepsSpec.push({
            kind: 'erc20_transfer',
            to: USDC_SEPOLIA,
            value: '0',
            data: encodeErc20Transfer(rec.address as `0x${string}`, amt),
            assetSymbol: 'USDC',
            amountChange: (-amt).toString(),
            gasUsed,
            gasFeeWei: gasFee.toString(),
          });
        } else if (kindMod === 3) {
          // Uniswap V3 ETH -> USDC swap
          const ethWei = 5_000_000_000_000_000n; // 0.005 ETH
          const gasUsed = 142_000;
          const gasFee = BigInt(gasUsed) * 1_700_000_000n;
          title = 'Swap 0.005 ETH for USDC';
          stepsSpec.push({
            kind: 'contract_call',
            to: SWAP_ROUTER_02.toLowerCase(),
            value: ethWei.toString(),
            data: encodeSwap(WETH_SEPOLIA, USDC_SEPOLIA, ethWei, 15_000_000n),
            assetSymbol: 'ETH',
            amountChange: (-(ethWei + gasFee)).toString(),
            gasUsed,
            gasFeeWei: gasFee.toString(),
          });
        } else if (kindMod === 4) {
          // Multi-step batch: Approve USDC + Swap USDC -> WETH
          const amt = 15_000_000n;
          const g1 = 46_100;
          const g2 = 148_500;
          title = 'Approve and swap 15 USDC to WETH';
          stepsSpec.push(
            {
              kind: 'contract_call',
              to: USDC_SEPOLIA,
              value: '0',
              data: encodeErc20Approve(SWAP_ROUTER_02 as `0x${string}`, amt),
              assetSymbol: 'USDC',
              amountChange: '0',
              gasUsed: g1,
              gasFeeWei: (BigInt(g1) * 1_500_000_000n).toString(),
            },
            {
              kind: 'contract_call',
              to: SWAP_ROUTER_02.toLowerCase(),
              value: '0',
              data: encodeSwap(USDC_SEPOLIA, WETH_SEPOLIA, amt, 4_500_000_000_000_000n),
              assetSymbol: 'USDC',
              amountChange: (-amt).toString(),
              gasUsed: g2,
              gasFeeWei: (BigInt(g2) * 1_500_000_000n).toString(),
            },
          );
        } else {
          // Contract interaction or deployment
          if (txCounter % 12 === 5) {
            const gasUsed = 385_400;
            const gasFee = BigInt(gasUsed) * 1_800_000_000n;
            title = 'Deploy EscrowVault contract';
            stepsSpec.push({
              kind: 'contract_deploy',
              to: '0x0000000000000000000000000000000000000000',
              value: '0',
              data: '0x6080604052',
              assetSymbol: 'ETH',
              amountChange: (-gasFee).toString(),
              gasUsed,
              gasFeeWei: gasFee.toString(),
            });
          } else {
            const gasUsed = 46_000;
            const gasFee = BigInt(gasUsed) * 1_500_000_000n;
            title = 'Revoke USDC allowance for SwapRouter02';
            stepsSpec.push({
              kind: 'contract_call',
              to: USDC_SEPOLIA,
              value: '0',
              data: encodeErc20Approve(SWAP_ROUTER_02 as `0x${string}`, 0n),
              assetSymbol: 'USDC',
              amountChange: '0',
              gasUsed,
              gasFeeWei: gasFee.toString(),
            });
          }
        }

        const rawJson = JSON.stringify({
          version: '1',
          requestId,
          chainId: CHAIN_ID,
          account: { type: 'eoa', address: WALLET },
          steps: stepsSpec.map((s) => ({ kind: s.kind, to: s.to, value: s.value, data: s.data })),
        });

        const totalGasCost = stepsSpec.reduce((acc, s) => acc + BigInt(s.gasFeeWei), 0n).toString();
        const finalJson = JSON.stringify({
          syntheticDemo: true,
          runId: ticketId,
          requestId,
          handoff: {
            chainId: CHAIN_ID,
            account: { type: 'eoa', address: WALLET },
            transactionRequests: stepsSpec.map((s, idx) => ({
              stepIndex: idx + 1,
              chainId: CHAIN_ID,
              from: WALLET,
              to: s.to,
              value: s.value,
              data: s.data,
            })),
          },
          simulation: {
            status: 'passed',
            chainId: CHAIN_ID,
            steps: stepsSpec.map((s, idx) => ({
              stepIndex: idx + 1,
              status: 'success',
              gasUsed: s.gasUsed,
              gasCost: s.gasFeeWei,
              maxGasCost: s.gasFeeWei,
              reasonCode: null,
            })),
            total: { gasCost: totalGasCost, maxGasCost: totalGasCost },
            balanceChangesExplained: true,
          },
          result: {
            status: 'awaiting_signature',
            ticketId,
            stepCount: stepsSpec.length,
          },
        });

        execute(
          `INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ticketId, USER_ID, linkedChat, requestId, 'awaiting_signature', deterministicHash(ticketId), rawJson, finalJson, ts],
        );

        execute(
          `INSERT INTO ticket_titles (ticket_id, user_id, title, created_at) VALUES (?, ?, ?, ?)`,
          [ticketId, USER_ID, title, ts],
        );

        const executedSteps = execStatus === 'succeeded' ? stepsSpec.length : 0;
        stepsSpec.forEach((s, idx) => {
          const stepIndex = idx + 1;
          const trxnId = `${ticketId}:${stepIndex}`;
          // Synthetic records intentionally leave tx_hash, block_number, and nonce NULL.
          execute(
            `INSERT INTO trxn_status (
               id, chain_id, to_address, value, data, status, tx_hash,
               gas_fee, gas_used, block_number, nonce, reason_code,
               asset_symbol, amount_change, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
            [
              trxnId,
              CHAIN_ID,
              s.to,
              s.value,
              s.data,
              stepStatus,
              execStatus === 'succeeded' || execStatus === 'failed' ? s.gasFeeWei : null,
              execStatus === 'succeeded' || execStatus === 'failed' ? s.gasUsed : null,
              reasonCode,
              s.assetSymbol,
              execStatus === 'succeeded' ? s.amountChange : '0',
              ts,
              ts + 15_000,
            ],
          );

          execute(
            `INSERT INTO execution_trxn_reference (
               execution_id, trxn_id, step_index, user_id, session_id,
               execution_status, step_count, executed_steps, reason_code,
               expires_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              ticketId,
              trxnId,
              stepIndex,
              USER_ID,
              linkedChat,
              execStatus,
              stepsSpec.length,
              executedSteps,
              reasonCode,
              ts + 900_000,
              ts,
              ts + 15_000,
            ],
          );
        });
      }
    }

    // 5. Prepared (simulation-only / dry_run) records (10 records)
    const preparedSpecs: Array<{
      num: string;
      daysAgo: number;
      chatId: string;
      simStatus: 'simulation_passed' | 'simulation_failed';
      reasonCode: string | null;
      warnings: string[];
      droppedSteps?: Array<{ stepIndex: number; reasonCode: string }>;
      items: Array<{ to: string; value: string; data: string; gasUsed: number; gasCost: string }>;
    }> = [
      {
        num: '01',
        daysAgo: 26,
        chatId: `${DEMO_PREFIX}chat-08`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [{ to: CONTACTS[4]!.address.toLowerCase(), value: '9000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' }],
      },
      {
        num: '02',
        daysAgo: 22,
        chatId: `${DEMO_PREFIX}chat-04`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [
          { to: CONTACTS[0]!.address.toLowerCase(), value: '5000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
          { to: CONTACTS[1]!.address.toLowerCase(), value: '4000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
        ],
      },
      {
        num: '03',
        daysAgo: 18,
        chatId: `${DEMO_PREFIX}chat-05`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [{
          to: SWAP_ROUTER_02.toLowerCase(),
          value: '8000000000000000',
          data: encodeSwap(WETH_SEPOLIA, USDC_SEPOLIA, 8_000_000_000_000_000n, 24_670_000n),
          gasUsed: 144_200,
          gasCost: '216300000000000',
        }],
      },
      {
        num: '04',
        daysAgo: 14,
        chatId: `${DEMO_PREFIX}chat-12`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [{ to: '0x0000000000000000000000000000000000000000', value: '0', data: '0x6080604052', gasUsed: 412_350, gasCost: '618525000000000' }],
      },
      {
        num: '05',
        daysAgo: 12,
        chatId: `${DEMO_PREFIX}chat-09`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: ['Step 2 excluded: exceeded per-transaction limit (0.01 ETH).'],
        droppedSteps: [{ stepIndex: 2, reasonCode: 'transaction_limit_exceeded' }],
        items: [
          { to: CONTACTS[0]!.address.toLowerCase(), value: '5000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
        ],
      },
      {
        num: '06',
        daysAgo: 10,
        chatId: `${DEMO_PREFIX}chat-10`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: ['Step 2 excluded: recipient is on the blocked list.'],
        droppedSteps: [{ stepIndex: 2, reasonCode: 'blocked_recipient' }],
        items: [
          { to: CONTACTS[2]!.address.toLowerCase(), value: '6000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
        ],
      },
      {
        num: '07',
        daysAgo: 7,
        chatId: `${DEMO_PREFIX}chat-06`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: ['Advisory: simulated gas cost exceeds requested 0.0002 ETH ceiling.'],
        items: [{
          to: SWAP_ROUTER_02.toLowerCase(),
          value: '0',
          data: encodeSwap(USDC_SEPOLIA, WETH_SEPOLIA, 20_000_000n, 6_300_000_000_000_000n),
          gasUsed: 165_000,
          gasCost: '247500000000000',
        }],
      },
      {
        num: '08',
        daysAgo: 5,
        chatId: `${DEMO_PREFIX}chat-14`,
        simStatus: 'simulation_failed',
        reasonCode: 'insufficient_token_balance',
        warnings: ['Simulated execution reverted: ERC20 transfer amount exceeds balance.'],
        items: [{
          to: USDC_SEPOLIA,
          value: '0',
          data: encodeErc20Transfer(CONTACTS[1]!.address as `0x${string}`, 500_000_000n),
          gasUsed: 29_500,
          gasCost: '44250000000000',
        }],
      },
      {
        num: '09',
        daysAgo: 3,
        chatId: `${DEMO_PREFIX}chat-16`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [
          { to: CONTACTS[0]!.address.toLowerCase(), value: '5000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
          { to: CONTACTS[1]!.address.toLowerCase(), value: '4000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
          { to: CONTACTS[2]!.address.toLowerCase(), value: '6000000000000000', data: '0x', gasUsed: 21_000, gasCost: '31500000000000' },
        ],
      },
      {
        num: '10',
        daysAgo: 1,
        chatId: `${DEMO_PREFIX}chat-17`,
        simStatus: 'simulation_passed',
        reasonCode: null,
        warnings: [],
        items: [{
          to: USDC_SEPOLIA,
          value: '0',
          data: encodeErc20Transfer(CONTACTS[4]!.address as `0x${string}`, 25_000_000n),
          gasUsed: 54_200,
          gasCost: '81300000000000',
        }],
      },
    ];

    for (const p of preparedSpecs) {
      const simId = `${DEMO_PREFIX}sim-${p.num}`;
      const attemptId = `${DEMO_PREFIX}attempt-${p.num}`;
      const taskId = `${DEMO_PREFIX}task-${p.num}`;
      const requestId = `${DEMO_PREFIX}sim-req-${p.num}`;
      const ts = daysAgo(p.daysAgo, 15, Number(p.num));
      const totalGas = p.items.reduce((acc, item) => acc + BigInt(item.gasCost), 0n).toString();

      const rawJson = JSON.stringify({
        version: '1',
        requestId,
        chainId: CHAIN_ID,
        account: { type: 'eoa', address: WALLET },
        steps: p.items.map((item) => ({ kind: 'contract_call', to: item.to, value: item.value, data: item.data })),
      });

      const finalJson = JSON.stringify({
        syntheticDemo: true,
        runId: simId,
        requestId,
        simulation: {
          status: p.simStatus === 'simulation_passed' ? 'passed' : 'failed',
          chainId: CHAIN_ID,
          steps: p.items.map((item, idx) => ({
            stepIndex: idx + 1,
            status: p.simStatus === 'simulation_passed' ? 'success' : 'reverted',
            gasUsed: item.gasUsed,
            gasCost: item.gasCost,
            maxGasCost: item.gasCost,
            reasonCode: p.reasonCode,
          })),
          total: { gasCost: totalGas, maxGasCost: totalGas },
          balanceChangesExplained: true,
        },
        ...(p.droppedSteps ? { droppedSteps: p.droppedSteps } : {}),
        result: {
          status: p.simStatus,
          ...(p.reasonCode ? { reasonCode: p.reasonCode } : {}),
          stepCount: p.items.length,
        },
      });

      execute(
        `INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [simId, USER_ID, p.chatId, requestId, p.simStatus, deterministicHash(simId), rawJson, finalJson, ts],
      );

      const snapshotJson = JSON.stringify({
        items: p.items.map((item, idx) => ({
          position: idx + 1,
          transaction: {
            stepIndex: idx + 1,
            chainId: CHAIN_ID,
            from: WALLET,
            to: item.to,
            value: item.value,
            data: item.data,
          },
        })),
      });

      const reviewJson = JSON.stringify({
        decision: 'approve',
        mode: 'dry_run',
        findings: ['Dry-run simulation reviewed against user intent.'],
        warnings: p.warnings,
      });

      execute(
        `INSERT INTO transaction_attempts (
           id, task_id, user_id, session_id, wallet_address, chain_id,
           attempt_number, correction_count, status, snapshot_json,
           simulation_id, review_json, policy_fingerprint, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 'dry_run', ?, ?, ?, ?, ?, ?)`,
        [attemptId, taskId, USER_ID, p.chatId, WALLET, CHAIN_ID, snapshotJson, simId, reviewJson, deterministicHash('policy-' + USER_ID), ts, ts],
      );
    }
  });
}

const { values } = parseArgs({ options: { reset: { type: 'boolean', default: false } } });
const config = getConfig();
const logger = getLogger();
const vaultContainer = createVaultContainer(config, logger);
initDatabase({ config, logger, vault: vaultContainer.vault });

try {
  resetSeededData();
  if (values.reset) {
    console.log('Removed all seeded demo records for user aryan.');
  } else {
    seedAll();
    const chats = query<{ c: number }>(`SELECT count(*) AS c FROM agent_sessions WHERE user_id = ? AND id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`])[0]?.c ?? 0;
    const msgs = query<{ c: number }>(`SELECT count(*) AS c FROM agent_messages WHERE session_id LIKE ?`, [`${DEMO_PREFIX}%`])[0]?.c ?? 0;
    const txs = query<{ c: number }>(`SELECT count(DISTINCT execution_id) AS c FROM execution_trxn_reference WHERE user_id = ? AND execution_id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`])[0]?.c ?? 0;
    const sims = query<{ c: number }>(`SELECT count(*) AS c FROM transaction_attempts WHERE user_id = ? AND id LIKE ?`, [USER_ID, `${DEMO_PREFIX}%`])[0]?.c ?? 0;
    const contacts = query<{ c: number }>(`SELECT count(*) AS c FROM phonebook_contacts WHERE user_id = ?`, [USER_ID])[0]?.c ?? 0;
    const blocked = query<{ c: number }>(`SELECT count(*) AS c FROM phonebook_blocked WHERE user_id = ? AND wallet_id = ?`, [USER_ID, WALLET])[0]?.c ?? 0;
    console.log(JSON.stringify({ chats, messages: msgs, transactions: txs, prepared: sims, contacts, blocked }, null, 2));
  }
} finally {
  vaultContainer.close();
  closeDatabase();
}
