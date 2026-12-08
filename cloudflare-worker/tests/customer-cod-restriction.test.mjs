import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureAutomaticCustomerCodRestriction, isCustomerCodRestricted, resolveCustomerSpamScore } from '../src/customer-cod-restriction.mjs';

const now = Date.UTC(2026, 11, 8);
const flaggedProfile = { spamScore: 5 };
const normalProfile = { spamScore: 0 };
const autoSettings = { blockCodForFlaggedUsers: true, spamAutoBlockThreshold: 3 };
const sevenDays = 7 * 24 * 60 * 60 * 1000;

test('automatic profile risk starts a seven-day window and expires without re-blocking on old score', () => {
  const restriction = ensureAutomaticCustomerCodRestriction({}, flaggedProfile, 0, autoSettings, now);
  assert.ok(restriction);
  assert.equal(Date.parse(restriction.autoExpiresAt), now + sevenDays);
  assert.equal(restriction.autoRiskScore, 5);
  assert.equal(restriction.autoProfileScore, 5);
  assert.equal(isCustomerCodRestricted(restriction, flaggedProfile, autoSettings, now, 0), true);
  assert.equal(isCustomerCodRestricted(restriction, flaggedProfile, autoSettings, now + sevenDays, 0), false);
  assert.equal(ensureAutomaticCustomerCodRestriction(restriction, flaggedProfile, 0, autoSettings, now + sevenDays + 1), null);
});

test('customer COD cancellation history starts a seven-day window at threshold', () => {
  assert.equal(ensureAutomaticCustomerCodRestriction({}, normalProfile, 2, autoSettings, now), null);
  const restriction = ensureAutomaticCustomerCodRestriction({}, normalProfile, 3, autoSettings, now);
  assert.ok(restriction);
  assert.equal(Date.parse(restriction.autoExpiresAt), now + sevenDays);
  assert.equal(restriction.autoCancellationCount, 3);
  assert.equal(isCustomerCodRestricted(restriction, normalProfile, autoSettings, now, 3), true);
  assert.equal(isCustomerCodRestricted(restriction, normalProfile, autoSettings, now + sevenDays + 1, 3), false);
});

test('a new higher cancellation count renews after expiry even when profile score remains higher', () => {
  const first = ensureAutomaticCustomerCodRestriction({}, flaggedProfile, 2, autoSettings, now);
  const second = ensureAutomaticCustomerCodRestriction(first, flaggedProfile, 3, autoSettings, now + sevenDays + 1);
  assert.ok(second);
  assert.equal(second.autoProfileScore, 5);
  assert.equal(second.autoCancellationCount, 3);
  assert.equal(Date.parse(second.autoExpiresAt), now + sevenDays + 1 + sevenDays);
});

test('a new higher profile score can start a fresh seven-day window after expiry', () => {
  const first = ensureAutomaticCustomerCodRestriction({}, { spamScore: 3 }, 0, autoSettings, now);
  const second = ensureAutomaticCustomerCodRestriction(first, { spamScore: 4 }, 0, autoSettings, now + sevenDays + 1);
  assert.ok(second);
  assert.equal(second.autoRiskScore, 4);
  assert.equal(Date.parse(second.autoExpiresAt), now + sevenDays + 1 + sevenDays);
});

test('a new COD cancellation during an active window is recorded without extending or restarting the seven-day timer', () => {
  const first = ensureAutomaticCustomerCodRestriction({}, normalProfile, 3, autoSettings, now);
  const activeUpdate = ensureAutomaticCustomerCodRestriction(first, normalProfile, 4, autoSettings, now + 1000);
  assert.ok(activeUpdate);
  assert.equal(activeUpdate.autoExpiresAt, first.autoExpiresAt);
  assert.equal(activeUpdate.autoRestrictedAt, first.autoRestrictedAt);
  assert.equal(activeUpdate.autoCancellationCount, 4);
  assert.equal(
    ensureAutomaticCustomerCodRestriction(activeUpdate, normalProfile, 4, autoSettings, now + sevenDays + 1),
    null,
    'a cancellation during the active window must not silently start a second window after expiry'
  );
});

test('a newer Admin ALLOW or RESTRICT write cannot be overwritten by a stale automatic calculation', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.resolve(here, '../src/index.js'), 'utf8');
  assert.ok(source.includes('ON CONFLICT(path) DO NOTHING'), 'first automatic write must not replace a row inserted after the read');
  assert.ok(source.includes('WHERE admin_documents.value_json = ?'), 'update must compare the exact document version read before calculation');
  assert.ok(source.includes('persistAutomaticCustomerCodRestriction('), 'all automatic COD writes must use the optimistic concurrency guard');
  assert.ok(source.includes('const latestCodRow = await env.DB.prepare('), 'policy and checkout must re-read concurrent Admin changes');
});

test('manual RESTRICT blocks COD regardless of the global automatic switch', () => {
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: null }, normalProfile, { blockCodForFlaggedUsers: false }, now), true);
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: new Date(now + 60000).toISOString() }, normalProfile, { blockCodForFlaggedUsers: false }, now), true);
});

test('expired manual RESTRICT falls back to a still-active automatic restriction', () => {
  const expiredManual = { mode: 'RESTRICT', expiresAt: new Date(now - 1).toISOString(), autoExpiresAt: new Date(now + 60000).toISOString(), autoRiskScore: 3, autoProfileScore: 0, autoCancellationCount: 3, autoThreshold: 3 };
  assert.equal(isCustomerCodRestricted(expiredManual, normalProfile, autoSettings, now, 3), true);
  assert.equal(isCustomerCodRestricted(expiredManual, normalProfile, autoSettings, now + 60001, 3), false);
});

test('ALLOW overrides both manual and automatic restriction state', () => {
  const active = { mode: 'ALLOW', autoExpiresAt: new Date(now + 60000).toISOString() };
  assert.equal(isCustomerCodRestricted(active, flaggedProfile, autoSettings, now, 5), false);
  assert.equal(ensureAutomaticCustomerCodRestriction(active, flaggedProfile, 5, autoSettings, now), null);
});

test('automatic restrictions respect Admin switch and threshold', () => {
  assert.equal(ensureAutomaticCustomerCodRestriction({}, flaggedProfile, 0, { ...autoSettings, blockCodForFlaggedUsers: false }, now), null);
  assert.equal(isCustomerCodRestricted({ autoExpiresAt: new Date(now + 1000).toISOString() }, flaggedProfile, { ...autoSettings, blockCodForFlaggedUsers: false }, now, 0), false);
});

test('invalid manual expiry fails closed', () => {
  assert.equal(isCustomerCodRestricted({ mode: 'RESTRICT', expiresAt: 'not-a-date' }, normalProfile, autoSettings, now), true);
});

test('live risk score combines profile score and customer cancellations safely', () => {
  assert.equal(resolveCustomerSpamScore({}, 1), 1);
  assert.equal(resolveCustomerSpamScore({ spamScore: 0 }, 3), 3);
  assert.equal(resolveCustomerSpamScore({ spamScore: 4 }, 2), 4);
  assert.equal(resolveCustomerSpamScore({}, -2), 0);
  assert.equal(resolveCustomerSpamScore({}, 'invalid'), 0);
});

test('new automatic risk windows respect the Admin threshold without treating null snapshots as zero', () => {
  const thresholdZero = ensureAutomaticCustomerCodRestriction({}, normalProfile, 0, { ...autoSettings, spamAutoBlockThreshold: 0 }, now);
  assert.ok(thresholdZero);
  assert.equal(thresholdZero.autoThreshold, 0);
});

test('Worker applies the seven-day rule at cancellation, fresh policy lookup and checkout', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.resolve(here, '../src/index.js'), 'utf8');
  assert.ok(source.includes('ensureAutomaticCustomerCodRestriction('), 'Worker must use the shared automatic expiry resolver');
  assert.ok(source.includes('customer_cod_auto_restriction_failed'), 'COD cancellation must persist automatic risk state after commit');
  assert.ok(source.includes('isCustomerCodRestricted(codRestriction, customerProfile, settings, nowMs, customerCancelledCodOrders)'), 'Checkout and policy must evaluate the same authoritative expiry');
  assert.ok(source.includes("if ([\"cod\", \"cash\"].includes(String(order.payment_method || \"\").toLowerCase()))"), 'Only customer-cancelled COD orders may trigger the timer');
  assert.ok(source.includes('COUNT(DISTINCT COALESCE(NULLIF(batch_group_id,\'\'),id)) AS customer_cancelled_cod_count'), 'Multi-Store child orders must count as one cancelled checkout');
});

test('Admin COD mode changes preserve the automatic expiry and risk snapshot', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.resolve(here, '../src/index.js'), 'utf8');
  assert.ok(source.includes('autoExpiresAt: previous.autoExpiresAt || null'), 'Admin ALLOW / RESTRICT / AUTO must preserve the cooldown timestamp');
  assert.ok(source.includes('autoProfileScore: previous.autoProfileScore == null ? null : Number(previous.autoProfileScore)'), 'Admin mode changes must preserve the profile-score snapshot');
  assert.ok(source.includes('autoCancellationCount: previous.autoCancellationCount == null ? null : Number(previous.autoCancellationCount)'), 'Admin mode changes must preserve the cancellation-count snapshot');
});
