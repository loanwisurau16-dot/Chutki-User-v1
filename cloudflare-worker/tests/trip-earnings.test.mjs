import test from "node:test";
import assert from "node:assert/strict";
import { calculateCheckoutTripEarning } from "../src/trip-earnings.mjs";

const config = {
  minimumPaise: 2000,
  includedKm: 2,
  extraPerKmPaise: 600,
  distanceRoadMultiplier: 1,
  distanceEarningsEnabled: true
};

const order = (id, storeLat, storeLng, pickup, createdAt = "2026-12-01T10:00:00.000Z") => ({
  id,
  batch_group_id: "checkout-1",
  store_lat: storeLat,
  store_lng: storeLng,
  delivery_latitude: 26.0,
  delivery_longitude: 90.0,
  pickup_verified_at: pickup,
  created_at: createdAt
});

test("single Store checkout keeps one minimum trip earning", () => {
  const result = calculateCheckoutTripEarning([
    order("order-1", 26.0, 90.0, "2026-12-01T10:05:00.000Z")
  ], config);
  assert.equal(result.totalEarningPaise, 2000);
  assert.equal(result.allocations.length, 1);
  assert.equal(result.allocations[0].earningPaise, 2000);
  assert.equal(result.totalDistanceKm, 0);
});

test("multi-Store checkout uses one minimum and one route-distance bonus", () => {
  const result = calculateCheckoutTripEarning([
    order("store-b", 26.0, 90.03, "2026-12-01T10:10:00.000Z"),
    order("store-a", 26.0, 90.01, "2026-12-01T10:05:00.000Z")
  ], config);
  assert.ok(result.totalDistanceKm > 4.9 && result.totalDistanceKm < 5.1);
  assert.equal(result.totalEarningPaise, 3800);
  assert.equal(result.allocations.reduce((sum, item) => sum + item.earningPaise, 0), result.totalEarningPaise);
  assert.ok(result.allocations.every(item => item.earningPaise > 0));
});

test("pickup timestamps determine actual Store visitation sequence", () => {
  const result = calculateCheckoutTripEarning([
    order("second", 26.0, 90.03, "2026-12-01T10:10:00.000Z"),
    order("first", 26.0, 90.01, "2026-12-01T10:05:00.000Z")
  ], config);
  assert.deepEqual(result.allocations.map(item => item.orderId), ["first", "second"]);
});

test("road multiplier and disabled distance mode use the Admin policy", () => {
  const orders = [
    order("one", 26.0, 90.01, "2026-12-01T10:05:00.000Z"),
    order("two", 26.0, 90.02, "2026-12-01T10:10:00.000Z")
  ];
  const normal = calculateCheckoutTripEarning(orders, config);
  const doubled = calculateCheckoutTripEarning(orders, { ...config, distanceRoadMultiplier: 2 });
  const flat = calculateCheckoutTripEarning(orders, { ...config, distanceEarningsEnabled: false });
  assert.ok(Math.abs(doubled.totalDistanceKm - normal.totalDistanceKm * 2) < 0.001);
  assert.equal(flat.totalEarningPaise, 2000);
});

test("mismatched customer pins or missing Store coordinates are rejected", () => {
  assert.throws(() => calculateCheckoutTripEarning([
    order("one", 26.0, 90.01, "2026-12-01T10:05:00.000Z"),
    { ...order("two", 26.0, 90.02, "2026-12-01T10:10:00.000Z"), delivery_latitude: 27.0 }
  ], config), /same customer delivery pin/);
  assert.throws(() => calculateCheckoutTripEarning([
    { ...order("broken", null, 90.01, "2026-12-01T10:05:00.000Z") }
  ], config), /valid Store pin/);
});

test("legacy rows without pickup times fall back deterministically to checkout creation order", () => {
  const result = calculateCheckoutTripEarning([
    order("later", 26.0, 90.03, null, "2026-12-01T10:10:00.000Z"),
    order("earlier", 26.0, 90.01, null, "2026-12-01T10:05:00.000Z")
  ], config);
  assert.deepEqual(result.allocations.map(item => item.orderId), ["earlier", "later"]);
});

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("Worker commits the complete checkout as one Rider trip payout", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
  const start = worker.indexOf('if(url.pathname==="/api/rider/complete-orders" && request.method==="POST"){');
  const end = worker.indexOf("// RIDER: ORDER LIVE LOCATION UPDATE", start);
  assert.ok(start >= 0 && end > start, "Rider trip completion route must exist");
  const route = worker.slice(start, end);
  for (const token of [
    "calculateCheckoutTripEarning(",
    "const groupIds=[...new Set(prepared.map(order=>order.batchGroupId))]",
    "MIXED_CHECKOUT_GROUPS",
    "CHECKOUT_TRIP_NOT_READY",
    "const requiredIds=",
    "row.rider_id!==a.user.id",
    "tripEarning.allocations",
    "allocation.earningPaise",
    "tripEarning.totalEarningPaise",
    "INSERT INTO delivery_earnings",
    "env.DB.batch(statements)"
  ]) assert.ok(route.includes(token), "Missing one-trip earning safeguard: " + token);
  assert.ok(!route.includes("const earning=earningConfig.minimumPaise+extraKm*earningConfig.extraPerKmPaise"),
    "A separate minimum must not be applied to each Store order in the same checkout");
});
