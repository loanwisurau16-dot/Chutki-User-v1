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
