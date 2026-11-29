import assert from 'node:assert/strict';
import { test } from 'vitest';
import { claimAutomaticStart } from '../automatic-start';

test('automatic confirmation start is claimed once per ticket, independently of re-renders or repeated announcements', () => {
  assert.equal(claimAutomaticStart('new-review-ticket-a'), true);
  assert.equal(claimAutomaticStart('new-review-ticket-a'), false);
  assert.equal(claimAutomaticStart('new-review-ticket-b'), true);
  assert.equal(claimAutomaticStart('new-review-ticket-a'), false);
});
