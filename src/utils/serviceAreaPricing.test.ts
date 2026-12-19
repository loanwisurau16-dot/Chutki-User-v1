import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCustomerDeliveryPricing } from './serviceAreaPricing.ts';

const stationZone = {
  id: 'GSG-02',
  name: 'Station & Hospital Road',
  centerLat: 26.4472,
  centerLng: 89.9854,
  radiusKm: 3.5,
  pinCodes: ['783360', '783361'],
  enabled: true,
  deliveryCharge: 40,
  freeDeliveryAbove: 299,
  minOrderAmount: 49,
  allowCod: true,
  allowUpi: true,
};

test('Station & Hospital Road charges ₹40 on a ₹50 cart', () => {
  const result = resolveCustomerDeliveryPricing({
    zones: { 'GSG-02': stationZone },
    latitude: 26.4472,
    longitude: 89.9854,
    address: 'Station Road, Gossaigaon, Assam, 783360',
    subtotal: 50,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 50,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.zoneId, 'GSG-02');
  assert.equal(result.baseDeliveryCharge, 40);
  assert.equal(result.freeDeliveryAbove, 299);
  assert.equal(result.deliveryCharge, 40);
  assert.equal(result.minOrderAmount, 49);
});

test('Station zone makes delivery free at exactly ₹299', () => {
  const result = resolveCustomerDeliveryPricing({
    zones: [stationZone],
    latitude: 26.4472,
    longitude: 89.9854,
    subtotal: 299,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 50,
  });
  assert.equal(result.deliveryCharge, 0);
});

test('nearest matching active zone wins when service areas overlap', () => {
  const core = {
    id: 'GSG-01',
    name: 'Gossaigaon Town Core',
    centerLat: 26.4524,
    centerLng: 89.9723,
    radiusKm: 3,
    pinCodes: ['783360'],
    enabled: true,
    deliveryCharge: 30,
    freeDeliveryAbove: 249,
  };
  const result = resolveCustomerDeliveryPricing({
    zones: [core, stationZone],
    latitude: 26.4472,
    longitude: 89.9854,
    subtotal: 50,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 50,
  });
  assert.equal(result.zoneId, 'GSG-02');
  assert.equal(result.deliveryCharge, 40);
});

test('paused area blocks checkout and returns its configured reason', () => {
  const result = resolveCustomerDeliveryPricing({
    zones: [{ ...stationZone, enabled: false, pauseReason: 'Riders unavailable' }],
    latitude: 26.4472,
    longitude: 89.9854,
    subtotal: 50,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 299,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'SERVICE_AREA_PAUSED');
  assert.match(result.message, /Riders unavailable/);
});

test('restrict mode blocks a location outside selected active zones', () => {
  const result = resolveCustomerDeliveryPricing({
    config: { restrictOrdersToSelectedAreas: true },
    zones: [stationZone],
    latitude: 26.7,
    longitude: 90.4,
    subtotal: 50,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 299,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'OUTSIDE_SERVICE_AREA');
});

test('Plus free delivery overrides the selected zone fee', () => {
  const result = resolveCustomerDeliveryPricing({
    zones: [stationZone],
    latitude: 26.4472,
    longitude: 89.9854,
    subtotal: 50,
    globalDeliveryCharge: 25,
    globalFreeDeliveryAbove: 299,
    plusActive: true,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.deliveryCharge, 0);
});
