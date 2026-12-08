import test from 'node:test';
import assert from 'node:assert/strict';
import { isCustomerCodRestricted } from '../src/customer-cod-restriction.mjs';

const now = Date.UTC(2026, 11, 8);
const flaggedProfile = { spamScore: 5 };
const normalProfile = { spamScore: 0 };
const autoSettings = { blockCodForFlaggedUsers: true, spamAutoBlockThreshold: 3 };

test('AUTO follows the existing Admin spam-score rule', () => {
  assert.equal(isCustomerCodRestricted(null, flaggedProfile, autoSettings, now), true);
  assert.equal(isCustomerCodRestricted({ mode: 'AUTO' }, normalProfile, autoSettings, now), false);
  assert.equal(isCustomerCodRestricted({ mode: 'AUTO' }, flaggedProfile, { ...autoSettings, blockCodForFlaggedUsers: false }, now), false);
});

test('RESTRICT manually blocks COD even when the global automated rule is disabled', () => {
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: null }, normalProfile, { blockCodForFlaggedUsers: false }, now), true);
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: new Date(now + 60_000).toISOString() }, normalProfile, { blockCodForFlaggedUsers: false }, now), true);
});

test('expired manual RESTRICT falls back to the automatic spam-score rule', () => {
  const expired = { mode: 'RESTRICT', expiresAt: new Date(now - 1).toISOString() };
  assert.equal(isCustomerCodRestricted(expired, normalProfile, autoSettings, now), false);
  assert.equal(isCustomerCodRestricted(expired, flaggedProfile, autoSettings, now), true);
});

test('ALLOW overrides only the per-user automated COD restriction', () => {
  assert.equal(isCustomerCodRestricted({ mode: 'ALLOW' }, flaggedProfile, autoSettings, now), false);
});

test('invalid manual expiry fails closed instead of silently restoring COD', () => {
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: 'not-a-date' }, normalProfile, autoSettings, now), true);
});
