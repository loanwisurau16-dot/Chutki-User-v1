import test from "node:test";
import assert from "node:assert/strict";
import { resolveServiceAreaPolicy } from "../src/service-area-policy.mjs";

const townZone = {
  id: "zone-core",
  name: "Gossaigaon Town Core",
  centerLat: 26.4524,
  centerLng: 89.9723,
  radiusKm: 3,
  pinCodes: ["783360"],
  enabled: true,
  deliveryCharge: 20,
  freeDeliveryAbove: 249,
  minOrderAmount: 99,
  allowCod: true,
  allowUpi: true,
  etaText: "15–20 mins",
};

test("uses the matching active zone fee, minimum order and ETA", () => {
  const result = resolveServiceAreaPolicy({
    zones: [townZone],
    latitude: 26.4528,
    longitude: 89.9726,
    subtotalPaise: 10000,
    paymentMode: "COD",
    settings: { minOrderAmount: 50, deliveryCharge: 25, freeDeliveryAbove: 299 },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.zoneId, "zone-core");
  assert.equal(result.deliveryFeePaise, 2000);
  assert.equal(result.minOrderPaise, 9900);
  assert.equal(result.etaText, "15–20 mins");
  assert.equal(result.usedFallback, false);
});

test("allows a configured service PIN to match even outside the zone radius", () => {
  const result = resolveServiceAreaPolicy({
    zones: [townZone],
    latitude: 26.50,
    longitude: 89.99,
    pinCode: "783-360",
    subtotalPaise: 30000,
    paymentMode: "UPI",
  });
  assert.equal(result.allowed, true);
  assert.equal(result.zoneId, "zone-core");
  assert.equal(result.deliveryFeePaise, 0);
});

test("does not truncate malformed longer PIN values into a valid service PIN", () => {
  const result = resolveServiceAreaPolicy({
    config: { restrictOrdersToSelectedAreas: true },
    zones: [townZone],
    latitude: 26.60,
    longitude: 90.20,
    pinCode: "7833609999",
    subtotalPaise: 30000,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "OUTSIDE_SERVICE_AREA");
});

test("uses fallback delivery fee when open mode is enabled and address is outside zones", () => {
  const result = resolveServiceAreaPolicy({
    config: { restrictOrdersToSelectedAreas: false, defaultFallbackCharge: 35 },
    zones: [townZone],
    latitude: 26.60,
    longitude: 90.20,
    subtotalPaise: 10000,
    paymentMode: "COD",
    settings: { freeDeliveryAbove: 299 },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.usedFallback, true);
  assert.equal(result.deliveryFeePaise, 3500);
});

test("blocks addresses outside active zones when Admin restricts orders to selected areas", () => {
  const result = resolveServiceAreaPolicy({
    config: {
      restrictOrdersToSelectedAreas: true,
      outsideAreaMessage: "Choose a supported Gossaigaon locality.",
    },
    zones: [townZone],
    latitude: 26.60,
    longitude: 90.20,
    subtotalPaise: 10000,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "OUTSIDE_SERVICE_AREA");
  assert.match(result.message, /supported Gossaigaon locality/);
});

test("fails closed when restriction is enabled but no active zones exist", () => {
  const result = resolveServiceAreaPolicy({
    config: { restrictOrdersToSelectedAreas: true },
    zones: [],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 10000,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "OUTSIDE_SERVICE_AREA");
  assert.match(result.message, /no active service areas/i);
});

test("blocks orders inside a paused zone and shows the configured pause reason", () => {
  const result = resolveServiceAreaPolicy({
    config: { restrictOrdersToSelectedAreas: false },
    zones: [{ ...townZone, enabled: false, pauseReason: "Heavy rain" }],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 10000,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "SERVICE_AREA_PAUSED");
  assert.equal(result.message, "Heavy rain");
});

test("enforces COD and UPI restrictions set on the matched zone", () => {
  const cod = resolveServiceAreaPolicy({
    zones: [{ ...townZone, allowCod: false }],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 10000,
    paymentMode: "COD",
  });
  const upi = resolveServiceAreaPolicy({
    zones: [{ ...townZone, allowUpi: false }],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 10000,
    paymentMode: "UPI",
  });
  assert.equal(cod.allowed, false);
  assert.equal(cod.code, "SERVICE_AREA_COD_DISABLED");
  assert.equal(upi.allowed, false);
  assert.equal(upi.code, "SERVICE_AREA_UPI_DISABLED");
});

test("preserves legacy global delivery fee when no service-area documents have been configured", () => {
  const result = resolveServiceAreaPolicy({
    config: {},
    zones: [],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 10000,
    settings: { deliveryCharge: 25, freeDeliveryAbove: 299, minOrderAmount: 50 },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.usedFallback, true);
  assert.equal(result.deliveryFeePaise, 2500);
  assert.equal(result.minOrderPaise, 5000);
});

test("keeps Plus free-delivery entitlement when a service zone is matched", () => {
  const result = resolveServiceAreaPolicy({
    zones: [townZone],
    latitude: 26.4524,
    longitude: 89.9723,
    subtotalPaise: 100,
    plusActive: true,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.deliveryFeePaise, 0);
});
