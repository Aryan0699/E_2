import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import {
  addContact,
  blockContact,
  deleteContact,
  getContact,
  isContactBlocked,
  listBlockedContacts,
  listContacts,
  unblockContact,
  updateContact,
} from '../../../src/phonebook/database.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';

let dir: string;

const USER_1 = 'user-alice';
const USER_2 = 'user-bob';
const WALLET_1 = '0x1111111111111111111111111111111111111111';
const WALLET_2 = '0x2222222222222222222222222222222222222222';
const BLOCKED_ADDR_1 = '0x3333333333333333333333333333333333333333';
const BLOCKED_ADDR_2 = '0x4444444444444444444444444444444444444444';

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'phonebook-db-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('phonebook contacts: CRUD lifecycle', () => {
  assert.equal(listContacts(USER_1).length, 0);

  // Add contact
  assert.equal(addContact(USER_1, { name: 'Charlie', address: BLOCKED_ADDR_1 }), true);
  // Duplicate name fails
  assert.equal(addContact(USER_1, { name: 'Charlie', address: BLOCKED_ADDR_2 }), false);

  // Get contact
  const contact = getContact(USER_1, 'Charlie');
  assert.ok(contact);
  assert.equal(contact.name, 'charlie');
  assert.equal(contact.address, BLOCKED_ADDR_1);

  // Update contact
  assert.equal(updateContact(USER_1, { name: 'Charlie', address: BLOCKED_ADDR_2 }), true);
  assert.equal(getContact(USER_1, 'Charlie')?.address, BLOCKED_ADDR_2);

  // Delete contact
  assert.equal(deleteContact(USER_1, 'Charlie'), true);
  assert.equal(getContact(USER_1, 'Charlie'), undefined);
});

test('phonebook rejects case-only duplicates and whitespace', () => {
  assert.equal(addContact(USER_1, { name: 'Adarsh', address: BLOCKED_ADDR_1 }), true);
  assert.equal(addContact(USER_1, { name: 'adarsh', address: BLOCKED_ADDR_2 }), false);
  assert.equal(getContact(USER_1, 'ADARSH')?.name, 'adarsh');
  assert.throws(() => addContact(USER_1, { name: 'Ada rsh', address: BLOCKED_ADDR_2 }), /INVALID_CONTACT_NAME/);
  assert.equal(deleteContact(USER_1, 'ADARSH'), true);
});

test('legacy case collisions cannot pick a recipient or update/delete multiple contacts', () => {
  const user = 'legacy-case-user';
  for (const [name, address] of [['Alice', BLOCKED_ADDR_1], ['alice', BLOCKED_ADDR_2]]) {
    execute('INSERT INTO phonebook_contacts (user_id, name, address, created_at, updated_at) VALUES (?, ?, ?, 1, 1)', [user, name!, address!]);
  }
  assert.equal(getContact(user, 'Alice'), undefined);
  assert.equal(getContact(user, 'alice'), undefined);
  assert.equal(updateContact(user, { name: 'ALICE', address: WALLET_1 }), false);
  assert.deepEqual(listContacts(user).map((c) => c.address), [BLOCKED_ADDR_1, BLOCKED_ADDR_2]);
  assert.equal(deleteContact(user, 'Alice'), true);
  assert.equal(listContacts(user).length, 1);
  assert.equal(getContact(user, 'ALICE')?.address, BLOCKED_ADDR_2);
});

test('legacy Unicode names use the same normalized identity as new contacts', () => {
  const user = 'legacy-unicode-user';
  execute('INSERT INTO phonebook_contacts (user_id, name, address, created_at, updated_at) VALUES (?, ?, ?, 1, 1)', [user, 'Ａｌｉｃｅ', BLOCKED_ADDR_1]);
  assert.equal(getContact(user, 'alice')?.address, BLOCKED_ADDR_1);
  assert.equal(addContact(user, { name: 'ALICE', address: BLOCKED_ADDR_2 }), false);
  assert.equal(updateContact(user, { name: 'Alice', address: BLOCKED_ADDR_2 }), true);
  assert.equal(getContact(user, 'alice')?.address, BLOCKED_ADDR_2);
  assert.equal(deleteContact(user, 'alice'), true);
});

test('blocked contacts are account-wide: add, list, update, and check status', () => {
  assert.equal(listBlockedContacts(USER_1, WALLET_1).length, 0);

  // Block an address for USER_1 and WALLET_1
  const entry = blockContact(USER_1, WALLET_1, {
    blockedAddress: BLOCKED_ADDR_1,
    name: 'SuspiciousContract',
  });
  assert.equal(entry.userId, USER_1);
  assert.equal(entry.walletId, '*');
  assert.equal(entry.blockedAddress, BLOCKED_ADDR_1.toLowerCase());
  assert.equal(entry.name, 'suspiciouscontract');

  // Check isContactBlocked
  assert.equal(isContactBlocked(USER_1, WALLET_1, BLOCKED_ADDR_1), true);
  // Blocked from one wallet means blocked for every wallet of the same user
  assert.equal(isContactBlocked(USER_1, WALLET_2, BLOCKED_ADDR_1), true);
  assert.equal(listBlockedContacts(USER_1, WALLET_2).length, 1);
  // Not blocked for another user
  assert.equal(isContactBlocked(USER_2, WALLET_1, BLOCKED_ADDR_1), false);

  // Update name for same blocked entry
  blockContact(USER_1, WALLET_1, {
    blockedAddress: BLOCKED_ADDR_1,
    name: 'ConfirmedPhishing',
  });
  const list = listBlockedContacts(USER_1, WALLET_1);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.name, 'confirmedphishing');

  // Global block using '*' walletId applies to all wallets of USER_1
  blockContact(USER_1, '*', {
    blockedAddress: BLOCKED_ADDR_2,
    name: 'GlobalMaliciousDrainer',
  });
  assert.equal(isContactBlocked(USER_1, WALLET_1, BLOCKED_ADDR_2), true);
  assert.equal(isContactBlocked(USER_1, WALLET_2, BLOCKED_ADDR_2), true);
  assert.equal(isContactBlocked(USER_2, WALLET_1, BLOCKED_ADDR_2), false);

  // Every wallet sees the same list
  assert.equal(listBlockedContacts(USER_1, WALLET_1).length, 2);
  assert.equal(listBlockedContacts(USER_1, WALLET_2).length, 2);

  // Unblocking from another wallet removes it for the whole account
  assert.equal(unblockContact(USER_1, WALLET_2, BLOCKED_ADDR_1), true);
  assert.equal(isContactBlocked(USER_1, WALLET_1, BLOCKED_ADDR_1), false);
  // Unblock non-existent returns false
  assert.equal(unblockContact(USER_1, WALLET_1, BLOCKED_ADDR_1), false);
});

test('blocked list rejects case-only duplicate names across the account', () => {
  blockContact(USER_1, WALLET_1, { blockedAddress: BLOCKED_ADDR_1, name: 'Adarsh' });
  assert.throws(() => blockContact(USER_1, WALLET_1, {
    blockedAddress: BLOCKED_ADDR_2, name: 'adarsh',
  }), /BLOCKED_NAME_EXISTS/);
  assert.throws(() => blockContact(USER_1, WALLET_1, {
    blockedAddress: BLOCKED_ADDR_2, name: 'Ada rsh',
  }), /INVALID_CONTACT_NAME/);
  // The same name from another wallet is still a duplicate: blocks are account-wide.
  assert.throws(() => blockContact(USER_1, WALLET_2, {
    blockedAddress: BLOCKED_ADDR_2, name: 'ADARSH',
  }), /BLOCKED_NAME_EXISTS/);
  assert.equal(listBlockedContacts(USER_1, WALLET_1).find((row) => row.blockedAddress === BLOCKED_ADDR_1)?.name, 'adarsh');
});
