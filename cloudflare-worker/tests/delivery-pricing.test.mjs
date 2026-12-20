import test from "node:test";
import assert from "node:assert/strict";
import { resolveDeliveryPricing } from "../src/delivery-pricing.mjs";

const baseConfig = {
  restrictOrdersToSelectedAreas: false,
  defaultFallbackCharge: 35,
  outsideAreaMessage: "Outside service area",
  zones: [
    {
      id: "town",
      name: "Town Core",
      areaCode: "GSG-01",
      centerLat: 26.4524,
      centerLng: 89.9723,
      radiusKm: 3,
      pinCodes: ["783360"],
      enabled: true,
      deliveryCharge: 30,
      freeDeliveryAbove: 249,
      minOrderAmount: 20,
      allowCod: true,
      allowUpi: true,
      priority: "EXPRESS",
      etaText: "15-20 mins",
    },
    {
      id: "outer",
      name: "Outer Zone",
      areaCode: "GSG-02",
      centerLat: 26.4524,
      centerLng: 89.9723,
      radiusKm: 4.5,
      pinCodes: ["783361"],
      enabled: true,
      deliveryCharge: 39,
      freeDeliveryAbove: 499,
      minOrderAmount: 99,
      allowCod: false,
      allowUpi: true,
      priority: "EXTENDED",
    },
  ],
};

test("active geofence zone overrides global Customizer fee and free threshold", () => {
  const result = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 20000,
    globalDeliveryCharge: 15, globalFreeDeliveryAbove: 299,
  });
  assert.equal(result.available, true);
  assert.equal(result.deliveryFeePaise, 3000);
  assert.equal(result.zoneId, "town");
  assert.equal(result.feeSource, "SERVICE_AREA");
});

test("zone-specific free delivery threshold and Plus exemption are respected", () => {
  const notFree = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 24800,
  });
  const free = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 24900,
  });
  const plusFree = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 1000, plusActive: true,
  });
  assert.equal(notFree.deliveryFeePaise, 3000);
  assert.equal(free.deliveryFeePaise, 0);
  assert.equal(plusFree.deliveryFeePaise, 0);
});

test("PIN-code match works when coordinates fall outside the zone circle", () => {
  const result = resolveDeliveryPricing({
    config: baseConfig, lat: 26.8, lng: 90.2, address: "Ward 2, Gossaigaon 783360",
    subtotalPaise: 10000,
  });
  assert.equal(result.available, true);
  assert.equal(result.matchedBy, "PIN_CODE");
  assert.equal(result.zoneId, "town");
});

test("smallest overlapping geofence is selected deterministically", () => {
  const result = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 10000,
  });
  assert.equal(result.zoneId, "town");
});

test("paused matching zone blocks checkout instead of silently using fallback", () => {
  const config = {
    ...baseConfig,
    zones: [{ ...baseConfig.zones[0], enabled: false, pauseReason: "Rider shortage" }],
  };
  const result = resolveDeliveryPricing({
    config, lat: 26.4525, lng: 89.9724, subtotalPaise: 10000,
  });
  assert.equal(result.available, false);
  assert.equal(result.code, "DELIVERY_SERVICE_AREA_PAUSED");
});

test("default outside-zone fallback matches the Admin Service Area default of ₹35", () => {
  const result = resolveDeliveryPricing({
    config: { zones: [], restrictOrdersToSelectedAreas: false },
    lat: 27.5, lng: 90.8, subtotalPaise: 10000,
    globalDeliveryCharge: 15, globalFreeDeliveryAbove: 299,
  });
  assert.equal(result.available, true);
  assert.equal(result.deliveryFeePaise, 3500);
  assert.equal(result.feeSource, "OUTSIDE_ZONE_FALLBACK");
});

test("outside-zone fallback fee is used when restriction is off", () => {
  const config = { ...baseConfig, zones: [] };
  const result = resolveDeliveryPricing({
    config, lat: 27.5, lng: 90.8, subtotalPaise: 10000,
    globalDeliveryCharge: 15, globalFreeDeliveryAbove: 299,
  });
  assert.equal(result.available, true);
  assert.equal(result.deliveryFeePaise, 3500);
  assert.equal(result.feeSource, "OUTSIDE_ZONE_FALLBACK");
});

test("outside-zone checkout is rejected when restriction is on", () => {
  const result = resolveDeliveryPricing({
    config: { ...baseConfig, restrictOrdersToSelectedAreas: true, zones: [] },
    lat: 27.5, lng: 90.8, subtotalPaise: 10000,
  });
  assert.equal(result.available, false);
  assert.equal(result.code, "DELIVERY_OUTSIDE_SERVICE_AREA");
});

test("zone minimum order and COD/UPI restrictions are returned to checkout", () => {
  const result = resolveDeliveryPricing({
    config: baseConfig, lat: 26.4525, lng: 89.9724, subtotalPaise: 10000,
    globalMinOrderAmount: 10,
  });
  assert.equal(result.minOrderAmount, 20);
  assert.equal(result.allowCod, true);
  assert.equal(result.allowUpi, true);
  const outer = resolveDeliveryPricing({
    config: { ...baseConfig, zones: [{ ...baseConfig.zones[1] }] },
    lat: 26.4524, lng: 89.9723, subtotalPaise: 10000,
  });
  assert.equal(outer.zoneId, "outer");
  assert.equal(outer.allowCod, false);
  assert.equal(outer.allowUpi, true);
});

test("a missing pin is rejected by the server when coordinates are required", () => {
  const result = resolveDeliveryPricing({
    config: baseConfig, address: "Gossaigaon", requireCoordinates: true,
  });
  assert.equal(result.available, false);
  assert.equal(result.code, "DELIVERY_LOCATION_REQUIRED");
});
