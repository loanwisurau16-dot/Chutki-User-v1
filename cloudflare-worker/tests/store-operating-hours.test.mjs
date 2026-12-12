import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STORE_ICON_PRESETS,
  getEffectiveStoreOpen,
  getStoreStatusOverrideExpiry,
  isStoreIconPreset,
  isStoreOpenBySchedule,
  parseStoreOperatingHours
} from '../src/store-schedule.mjs';

const atIst = (isoUtc) => Date.parse(isoUtc);

// 2026-12-10T03:30:00Z is 09:00 in Asia/Kolkata.
test('parses strict 24-hour Store hours and rejects equal or malformed times', () => {
  assert.deepEqual(parseStoreOperatingHours('09:00-21:30'), {
    openMinute: 540,
    closeMinute: 1290
  });
  assert.equal(parseStoreOperatingHours('7:00 AM - 9:00 PM').openMinute, 420);
  assert.equal(parseStoreOperatingHours('09:00-09:00'), null);
  assert.equal(parseStoreOperatingHours('25:00-26:00'), null);
  assert.equal(parseStoreOperatingHours('opening soon'), null);
});

test('opens at the exact IST opening boundary and closes at the exact closing boundary', () => {
  assert.equal(isStoreOpenBySchedule('09:00-18:00', atIst('2026-12-10T03:29:00Z')), false);
  assert.equal(isStoreOpenBySchedule('09:00-18:00', atIst('2026-12-10T03:30:00Z')), true);
  assert.equal(isStoreOpenBySchedule('09:00-18:00', atIst('2026-12-10T12:29:00Z')), true);
  assert.equal(isStoreOpenBySchedule('09:00-18:00', atIst('2026-12-10T12:30:00Z')), false);
});

test('supports an overnight Store schedule', () => {
  assert.equal(isStoreOpenBySchedule('18:00-02:00', atIst('2026-12-10T12:30:00Z')), true);
  assert.equal(isStoreOpenBySchedule('18:00-02:00', atIst('2026-12-10T18:29:00Z')), true);
  assert.equal(isStoreOpenBySchedule('18:00-02:00', atIst('2026-12-10T20:30:00Z')), false);
});

test('manual open/close override expires at the next scheduled boundary', () => {
  const openOverrideUntil = getStoreStatusOverrideExpiry(
    '09:00-18:00',
    true,
    atIst('2026-12-10T14:30:00Z') // 20:00 IST
  );
  assert.equal(openOverrideUntil, '2026-12-11T12:30:00.000Z');

  const closedOverrideUntil = getStoreStatusOverrideExpiry(
    '09:00-18:00',
    false,
    atIst('2026-12-10T04:30:00Z') // 10:00 IST
  );
  assert.equal(closedOverrideUntil, '2026-12-11T03:30:00.000Z');
});

test('effective status respects a live manual override, then returns to schedule', () => {
  const store = {
    status: 'active',
    approved: 1,
    suspended: 0,
    is_open: 1,
    hours: '09:00-18:00'
  };
  assert.equal(getEffectiveStoreOpen(store, {
    manualStoreStatusOverride: 'CLOSED',
    manualStoreStatusOverrideUntil: '2026-12-10T12:30:00.000Z'
  }, atIst('2026-12-10T04:30:00Z')), false);

  assert.equal(getEffectiveStoreOpen(store, {
    manualStoreStatusOverride: 'CLOSED',
    manualStoreStatusOverrideUntil: '2026-12-10T12:30:00.000Z'
  }, atIst('2026-12-11T03:30:00Z')), true);
});

test('closed, unapproved, and suspended Stores cannot appear open', () => {
  assert.equal(getEffectiveStoreOpen({
    status: 'active', approved: 1, suspended: 0, is_open: 1, hours: '09:00-18:00'
  }, {}, atIst('2026-12-10T12:30:00Z')), false);
  assert.equal(getEffectiveStoreOpen({
    status: 'pending', approved: 0, suspended: 0, is_open: 1, hours: '09:00-18:00'
  }, {}, atIst('2026-12-10T04:30:00Z')), false);
  assert.equal(getEffectiveStoreOpen({
    status: 'active', approved: 1, suspended: 1, is_open: 1, hours: '09:00-18:00'
  }, {}, atIst('2026-12-10T04:30:00Z')), false);
});

test('only the four built-in Store icon presets are accepted', () => {
  assert.equal(STORE_ICON_PRESETS.length, 4);
  for (const key of ['preset:grocery', 'preset:vegetables', 'preset:fruits', 'preset:general']) {
    assert.equal(isStoreIconPreset(key), true);
  }
  assert.equal(isStoreIconPreset('preset:unknown'), false);
  assert.equal(isStoreIconPreset('https://example.com/banner.jpg'), false);
});

test('Store profile, customer catalogs and server checkout all enforce the same schedule', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const worker = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');

  assert.ok(worker.includes('from "./store-schedule.mjs"'), 'Worker must import the tested schedule helper');
  assert.equal(
    (worker.match(/isOpen:getEffectiveStoreOpen\(s,profileSettings\)/g) || []).length,
    2,
    'Public catalog and customer bootstrap must return the same schedule-derived Store status'
  );
  assert.ok(worker.includes('is_open:effectiveOpenInt'), 'Store profile must report the current effective schedule state');
  assert.ok(worker.includes('parseStoreOperatingHours(hours)'), 'Store profile writes must validate opening and closing time');
  assert.ok(worker.includes('isStoreIconPreset(imageUrl)'), 'Store profile writes must validate built-in icon keys');
  assert.ok(worker.includes('getStoreStatusOverrideExpiry'), 'Manual open/close must expire at the next schedule boundary');
  assert.ok(worker.includes('getEffectiveStoreOpen(scheduleStore'), 'Checkout must re-check the current Store schedule on D1');
  assert.ok(worker.includes('code:"STORE_CLOSED"'), 'Checkout must fail closed outside Store operating hours');

  const adminStart = worker.indexOf('if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET")');
  const adminEnd = worker.indexOf('// ADMIN CONFIG DOCUMENT API', adminStart);
  assert.ok(adminStart >= 0 && adminEnd > adminStart, 'Admin dashboard Store read model is missing');
  const adminDashboard = worker.slice(adminStart, adminEnd);
  assert.ok(adminDashboard.includes("store/*/profile_settings"), 'Admin must load Store schedule settings');
  assert.ok(adminDashboard.includes('const adminStores = (stores.results || []).map(store => ({'), 'Admin must derive Store open/closed status from hours');
  assert.ok(adminDashboard.includes('getEffectiveStoreOpen('), 'Admin Store list must use the canonical IST schedule helper');
  assert.ok(adminDashboard.includes('stores:adminStores'), 'Admin must return schedule-derived Store status to the dashboard');
});


test('Admin can manually open a Store after scheduled closing until the next closing boundary', () => {
  const now = atIst('2026-12-12T16:28:00Z'); // 21:58 IST, after 07:00-21:00 hours.
  const manualOverrideUntil = getStoreStatusOverrideExpiry('07:00-21:00', true, now);
  assert.equal(manualOverrideUntil, '2026-12-13T15:30:00.000Z');

  const store = {
    status: 'active',
    approved: 1,
    suspended: 0,
    is_open: 1,
    hours: '07:00-21:00'
  };
  const override = {
    manualStoreStatusOverride: 'OPEN',
    manualStoreStatusOverrideUntil: manualOverrideUntil
  };
  assert.equal(getEffectiveStoreOpen(store, override, now), true);
  assert.equal(getEffectiveStoreOpen(store, override, atIst('2026-12-13T15:29:59Z')), true);
  assert.equal(getEffectiveStoreOpen(store, override, atIst('2026-12-13T15:30:00Z')), false);
});

test('Admin Store update persists the manual override consumed by customer catalog and Store profile', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const worker = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
  const start = worker.indexOf('if (b.action === "store-update")');
  const end = worker.indexOf('if (b.action === "product-save")', start);
  assert.ok(start >= 0 && end > start, 'Admin Store update action is missing');
  const handler = worker.slice(start, end);

  assert.ok(handler.includes('getStoreStatusOverrideExpiry(hours,requestedOpen,Date.now())'));
  assert.ok(handler.includes('"store/"+sid+"/profile_settings"'));
  assert.ok(handler.includes('manualStoreStatusOverride'));
  assert.ok(handler.includes('manualStoreStatusOverrideUntil'));
  assert.ok(handler.includes('INSERT INTO admin_documents'));
  assert.ok(handler.includes('await env.DB.batch(statements)'), 'Store row, schedule override and audit must be written atomically');
  assert.ok(handler.includes('getEffectiveStoreOpen('), 'Admin response must report effective Store status after the write');
  assert.ok(handler.includes('is_open:effectiveOpen'), 'Admin save must return the status customer catalog will consume');
});
