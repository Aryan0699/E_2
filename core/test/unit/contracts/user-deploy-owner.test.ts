import assert from 'node:assert/strict';
import { test } from 'node:test';
import { constructionTimeSender } from '../../../src/contracts/user_deploy.js';

test('msg.sender / tx.origin at construction are detected; explicit owner parameter passes', () => {
  assert.equal(constructionTimeSender('contract A is Ownable { constructor() Ownable(msg.sender) {} }'), 'msg.sender');
  assert.equal(constructionTimeSender('contract A { address owner; constructor() { owner = msg.sender; } }'), 'msg.sender');
  assert.equal(constructionTimeSender('contract A { address public owner = msg.sender; }'), 'msg.sender');
  assert.equal(constructionTimeSender('contract A { address owner; constructor() { owner = tx.origin; } }'), 'tx.origin');
  const good = `contract A is Ownable {
    // msg.sender in a comment is fine
    constructor(address initialOwner) Ownable(initialOwner) {}
    function f() external { address who = msg.sender; emit X(who); }
  }`;
  assert.equal(constructionTimeSender(good), null);
});
