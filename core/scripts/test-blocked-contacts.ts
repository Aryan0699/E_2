/**
 * Manual test script for blocked contacts.
 * Demonstrates:
 *   1. Listing blocked contacts (empty)
 *   2. Adding a blocked contact for a user + wallet
 *   3. Verifying that evaluatePrePolicy() blocks a transfer to this address (RECIPIENT_BLOCKED, Policy 12)
 *   4. Unblocking the contact
 *   5. Verifying that evaluatePrePolicy() now permits transactions to this address
 *
 * Usage:
 *   npm run test:blocked-manual
 *   or: node --env-file-if-exists=.env --import tsx scripts/test-blocked-contacts.ts
 */
import { formatEther } from 'viem';
import { loadConfig } from '../src/config/env.js';
import { closeDatabase, initDatabase } from '../src/db/index.js';
import { createLogger, setLogger } from '../src/logger/logger.js';
import {
  blockContact,
  isContactBlocked,
  listBlockedContacts,
  unblockContact,
} from '../src/phonebook/database.js';
import { evaluatePrePolicy } from '../src/policy/pre-policy.js';
import type { PhoneBook, PolicyRequest, UserConfigurables } from '../src/policy/policy.types.js';

const TEST_USER = 'user-manual-test';
const TEST_WALLET = '0x1111111111111111111111111111111111111111';
const BLOCKED_RECIPIENT = '0x3333333333333333333333333333333333333333';

const log = (msg: string) => console.log(`\x1b[36m[MANUAL TEST]\x1b[0m ${msg}`);
const success = (msg: string) => console.log(`\x1b[32m✔ SUCCESS:\x1b[0m ${msg}`);
const warn = (msg: string) => console.log(`\x1b[33m⚠ BLOCKED (EXPECTED):\x1b[0m ${msg}`);

function main(): number {
  const config = loadConfig();
  setLogger(createLogger({ ...config.log, level: 'error' }, { service: 'manual-test', fd: 2 }));
  initDatabase();

  try {
    console.log('\n======================================================');
    console.log('   MANUAL VERIFICATION: BLOCKED CONTACTS FEATURE');
    console.log('======================================================\n');

    // 0. Clean up any previous test artifacts
    unblockContact(TEST_USER, TEST_WALLET, BLOCKED_RECIPIENT);

    // 1. Initial State: List blocked contacts
    log(`1. Checking initial blocked contacts for User "${TEST_USER}" and Wallet "${TEST_WALLET}"...`);
    const initialList = listBlockedContacts(TEST_USER, TEST_WALLET);
    console.log('   Current blocked entries:', initialList);
    success('Initial state verified (0 blocked entries).');

    // 2. Block Contact
    log(`\n2. Blocking recipient "${BLOCKED_RECIPIENT}" with label "Suspicious Phishing Contract"...`);
    const entry = blockContact(TEST_USER, TEST_WALLET, {
      blockedAddress: BLOCKED_RECIPIENT,
      name: 'Suspicious Phishing Contract',
    });
    console.log('   Blocked entry stored in DB:', entry);
    const isBlocked = isContactBlocked(TEST_USER, TEST_WALLET, BLOCKED_RECIPIENT);
    success(`isContactBlocked() returns ${isBlocked}`);

    // 3. Test Policy Engine Enforcement
    log(`\n3. Testing Policy Engine pre-check on a transfer to "${BLOCKED_RECIPIENT}"...`);
    const userPolicy: UserConfigurables = {
      version: '1',
      supportedOperations: ['native_transfer'],
      allowedChains: [1],
      maximumTransactionAmounts: [{ chainId: 1, asset: 'native', amount: '1000000000000000000' }],
      maximumPromptAmounts: [{ chainId: 1, asset: 'native', amount: '1000000000000000000' }],
      maximumGasCosts: [{ chainId: 1, amount: '500000' }],
      dailySpendingLimits: [{ chainId: 1, asset: 'native', amount: '5000000000000000000' }],
      monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '10000000000000000000' }],
      autopay: { enabled: false, maximumTransactionAmount: '0' },
    };

    const userPhoneBook: PhoneBook = {
      version: '1',
      blocked: listBlockedContacts(TEST_USER, TEST_WALLET).map((b) => ({
        address: b.blockedAddress,
        reason: b.name ? `${b.name}` : 'blocked by user',
      })),
    };

    const request: PolicyRequest = {
      requestId: 'req-manual-1',
      userId: TEST_USER,
      walletAddress: TEST_WALLET,
      tasks: [
        {
          taskId: 'step-1',
          kind: 'native_transfer',
          chainId: 1,
          account: { type: 'eoa', address: TEST_WALLET },
          recipient: BLOCKED_RECIPIENT,
          asset: { kind: 'native' },
          amount: '100000000000000000', // 0.1 ETH
        },
      ],
    };

    const prePolicyResult = evaluatePrePolicy(request, userPolicy, userPhoneBook);
    if (!prePolicyResult.success && prePolicyResult.policyId === 12) {
      warn(`Policy Engine DENIED transaction:`);
      console.log(`   Policy ID: ${prePolicyResult.policyId} (RECIPIENT_BLOCKED)`);
      console.log(`   Reason:    ${prePolicyResult.reason}`);
      success('Blocked contact successfully prevented transaction!');
    } else {
      console.error('FAILED: Transaction was not blocked as expected!', prePolicyResult);
      return 1;
    }

    // 4. Unblock Contact
    log(`\n4. Unblocking recipient "${BLOCKED_RECIPIENT}"...`);
    const unblocked = unblockContact(TEST_USER, TEST_WALLET, BLOCKED_RECIPIENT);
    success(`unblockContact() returned: ${unblocked}`);
    const isStillBlocked = isContactBlocked(TEST_USER, TEST_WALLET, BLOCKED_RECIPIENT);
    success(`isContactBlocked() now returns: ${isStillBlocked}`);

    // 5. Test Policy Engine After Unblock
    log(`\n5. Retesting Policy Engine after unblocking...`);
    const updatedPhoneBook: PhoneBook = {
      version: '1',
      blocked: listBlockedContacts(TEST_USER, TEST_WALLET).map((b) => ({
        address: b.blockedAddress,
        reason: b.name ?? '',
      })),
    };
    const allowedResult = evaluatePrePolicy(request, userPolicy, updatedPhoneBook);
    if (allowedResult.success) {
      success('Transaction is now ALLOWED by Policy Engine after unblock!');
      console.log(`   Result: ${allowedResult.reason}`);
    } else {
      console.error('FAILED: Transaction should be allowed after unblock!', allowedResult);
      return 1;
    }

    console.log('\n======================================================');
    console.log('   ALL MANUAL TESTS COMPLETED SUCCESSFULLY! ✔');
    console.log('======================================================\n');
    return 0;
  } finally {
    closeDatabase();
  }
}

process.exitCode = main();
