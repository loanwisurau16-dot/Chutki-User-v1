import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTO_COD_RESTRICTION_WINDOW_MS, isCustomerCodRestricted, resolveCustomerCodRiskSnapshot } from '../src/customer-cod-restriction.mjs';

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

test('automatic COD restrictions expire when the threshold events age out of the rolling seven-day window', () => {
  const events = [now - 1_000, now - 2_000, now - 3_000];
  const active = resolveCustomerCodRiskSnapshot(events, 3, now);
  assert.equal(active.customerCancelledCodOrders, 3);
  assert.equal(active.spamScore, 3);
  assert.equal(active.automaticRestricted, true);
  assert.equal(active.automaticRestrictionUntil, now - 3_000 + AUTO_COD_RESTRICTION_WINDOW_MS);

  const expiredAt = now + 8 * 24 * 60 * 60 * 1000;
  const expired = resolveCustomerCodRiskSnapshot(events, 3, expiredAt);
  assert.equal(expired.customerCancelledCodOrders, 0);
  assert.equal(expired.automaticRestricted, false);
  assert.equal(expired.automaticRestrictionUntil, null);
});

test('a new customer cancellation inside the rolling window can extend the automatic restriction', () => {
  const events = [now - 1_000, now - 2_000, now - 3_000];
  const previous = resolveCustomerCodRiskSnapshot(events, 3, now);
  const nextNow = now + 24 * 60 * 60 * 1000;
  const next = resolveCustomerCodRiskSnapshot([...events, nextNow - 500], 3, nextNow);
  assert.equal(next.customerCancelledCodOrders, 4);
  assert.ok(next.automaticRestrictionUntil > previous.automaticRestrictionUntil);
});

test('events at the seven-day boundary and future dates are ignored', () => {
  const events = [now - AUTO_COD_RESTRICTION_WINDOW_MS, now + 60_000];
  const result = resolveCustomerCodRiskSnapshot(events, 1, now);
  assert.equal(result.customerCancelledCodOrders, 0);
  assert.equal(result.automaticRestricted, false);
});

test('Admin ALLOW and manual RESTRICT remain independent from automatic expiry', () => {
  const active = resolveCustomerCodRiskSnapshot([now - 1_000, now - 2_000, now - 3_000], 3, now);
  assert.equal(isCustomerCodRestricted({ mode: 'ALLOW' }, { spamScore: active.spamScore }, autoSettings, now), false);
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: null }, { spamScore: 0 }, { ...autoSettings, blockCodForFlaggedUsers: false }, now), true);
  const expired = resolveCustomerCodRiskSnapshot([now - 1_000, now - 2_000, now - 3_000], 3, now + 8 * 24 * 60 * 60 * 1000);
  assert.equal(isCustomerCodRestricted({ mode: 'AUTO' }, { spamScore: expired.spamScore }, autoSettings, now + 8 * 24 * 60 * 60 * 1000), false);
});
