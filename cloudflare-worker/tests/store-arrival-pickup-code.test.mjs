import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { encryptPickupCode, decryptPickupCode, sha256Hex } from "../src/pickup-code-crypto.mjs";
import { isWithinStorePickupGeofence } from "../src/rider-dispatch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const now = Date.parse("2026-12-06T12:00:00.000Z");

test("pickup code is encrypted at rest and decrypts only for the same order", async () => {
  const secret = "test-secret-that-is-long-enough-for-hkdf";
  const code = "4817";
  const envelope = await encryptPickupCode(secret, "order-A", code);
  const serialized = JSON.stringify(envelope);
  assert.equal(serialized.includes(code), false);
  assert.equal(await decryptPickupCode(secret, "order-A", envelope), code);
  assert.equal(await sha256Hex(code), await sha256Hex("4817"));
  await assert.rejects(() => decryptPickupCode(secret, "order-B", envelope));
  await assert.rejects(() => decryptPickupCode("wrong-secret", "order-A", envelope));
});

test("pickup code envelope rejects tampering and malformed plaintext", async () => {
  const envelope = await encryptPickupCode("test-secret", "order-1", "0007");
  const tampered = { ...envelope, ciphertext: envelope.ciphertext.slice(0, -2) + "AA" };
  await assert.rejects(() => decryptPickupCode("test-secret", "order-1", tampered));
  await assert.rejects(() => encryptPickupCode("test-secret", "order-1", "12A4"));
});

test("Store geofence allows only fresh accurate GPS within 150 metres", () => {
  const base = {
    gps_last_seen: new Date(now - 10000).toISOString(),
    gps_accuracy: 25,
    rider_current_latitude: 26.0,
    rider_current_longitude: 90.0,
    store_latitude: 26.001,
    store_longitude: 90.0
  };
  assert.equal(isWithinStorePickupGeofence(base, now), true);
  assert.equal(isWithinStorePickupGeofence({ ...base, store_latitude: 26.002 }, now), false);
  assert.equal(isWithinStorePickupGeofence({ ...base, gps_last_seen: new Date(now - 31000).toISOString() }, now), false);
  assert.equal(isWithinStorePickupGeofence({ ...base, gps_accuracy: 51 }, now), false);
  assert.equal(isWithinStorePickupGeofence({ ...base, gps_accuracy: null }, now), false);
  assert.equal(isWithinStorePickupGeofence({ ...base, rider_current_latitude: 95 }, now), false);
});

test("Store cannot accept or prepare an order locked by Admin", () => {
  const start = worker.indexOf('url.pathname === "/api/store/orders/status"');
  const end = worker.indexOf('// STORE: VIEW OWN ORDERS', start);
  assert.ok(start >= 0 && end > start, "Store order status route missing");
  const route = worker.slice(start, end);
  assert.ok(route.includes("cancellation_locked"), "Store must load the Admin cancellation lock");
  assert.ok(route.includes("Number(order.cancellation_locked || 0) === 1"), "Locked orders must be rejected before pickup-code issuance");
  assert.ok(route.includes("COALESCE(cancellation_locked,0)=0"), "The atomic status update must recheck the lock");
  assert.ok(route.includes("updated_at = ? AND COALESCE(cancellation_locked,0)=0"), "The order event must only be recorded while the lock remains clear");
});
test("Store acceptance issues encrypted code; Rider sync releases it only after accept, Ready and arrival", () => {
  const acceptStart = worker.indexOf('url.pathname === "/api/store/orders/status"');
  const readyStart = worker.indexOf('url.pathname === "/api/store/orders/ready-for-pickup"');
  const verifyStart = worker.indexOf('url.pathname === "/api/rider/verify-pickup"');
  const syncStart = worker.indexOf('url.pathname === "/api/rider/sync"');
  assert.ok(acceptStart >= 0 && readyStart > acceptStart && verifyStart > readyStart && syncStart > verifyStart);
  const accept = worker.slice(acceptStart, readyStart);
  const sync = worker.slice(syncStart, worker.indexOf("// RIDER KYC:", syncStart));
  assert.ok(accept.includes('nextStatus === "confirmed"'));
  assert.ok(accept.includes("encryptPickupCode(env.JWT_SECRET"));
  assert.ok(accept.includes('"pickup_codes/" + orderId'));
  assert.ok(accept.includes('pickup_code: pickupCode'));
  assert.ok(sync.includes('rawStatus === "ready_for_pickup" && !!o.rider_accepted_at'));
  assert.ok(sync.includes("withinStoreGeofence"));
  assert.ok(sync.includes("getEncryptedPickupCode(env, o.id, o.pickup_code_hash)"));
  assert.ok(sync.includes("pickupOtp:pickupCode"));
});

test("Store order refresh repairs legacy hashes without encrypted envelopes", () => {
  const helperStart = worker.indexOf("async function ensureStorePickupCode");
  const helperEnd = worker.indexOf("function isRiderAtStoreForPickup", helperStart);
  const storeStart = worker.indexOf("// STORE: VIEW OWN ORDERS");
  const storeEnd = worker.indexOf("// STORE: MARK ORDER READY FOR PICKUP", storeStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "Store pickup recovery helper missing");
  assert.ok(storeStart >= 0 && storeEnd > storeStart, "Store order list route missing");
  const helper = worker.slice(helperStart, helperEnd);
  const storeRoute = worker.slice(storeStart, storeEnd);
  for (const token of [
    '"confirmed", "preparing", "ready_for_pickup"',
    "order?.pickup_verified_at != null",
    "cancellation_locked",
    "await getEncryptedPickupCode(env, orderId, order.pickup_code_hash)",
    "crypto.getRandomValues",
    "await sha256Hex(code)",
    "await encryptPickupCode(env.JWT_SECRET, orderId, code)",
    "UPDATE orders SET pickup_code_hash=?",
    "pickup_code_hash IS ?",
    "pickup_verified_at IS NULL",
    "COALESCE(cancellation_locked,0)=0",
    '"pickup_codes/" + orderId',
    "await env.DB.batch([",
    "orderChanged && eventWritten && envelopeWritten"
  ]) assert.ok(helper.includes(token), "Missing safe pickup recovery guard: "+token);
  assert.ok(storeRoute.includes("ensureStorePickupCode(env, order, store.id, authResult.user.id)"),
    "Store order refresh must automatically repair missing legacy encrypted codes");
});

test("Pickup verification repeats assignment, acceptance, Ready and Store arrival checks", () => {
  const start = worker.indexOf('url.pathname === "/api/rider/verify-pickup"');
  const end = worker.indexOf("// LEGACY RIDER: SINGLE-ORDER DELIVERY COMPLETION.", start);
  assert.ok(start >= 0 && end > start);
  const verify = worker.slice(start, end);
  for (const token of [
    "o.rider_id=?",
    "if (!order.rider_accepted_at)",
    'order.status !== "ready_for_pickup"',
    "isRiderAtStoreForPickup(order)",
    '"pickup_codes/" + orderId'
  ]) assert.ok(verify.includes(token), "Missing pickup guard: " + token);
});


test("Store order list bulk-loads items instead of issuing one D1 query per order", () => {
  const start = worker.indexOf("// STORE: VIEW OWN ORDERS");
  const end = worker.indexOf("// STORE: MARK ORDER READY FOR PICKUP", start);
  assert.ok(start >= 0 && end > start, "Store order list route missing");
  const route = worker.slice(start, end);
  assert.ok(route.includes("const itemBatchSize = 50"), "Order item fetch must use bounded batches");
  assert.ok(route.includes("WHERE order_id IN (${placeholders})"), "Order item fetch must use one IN query per bounded batch");
  assert.ok(route.includes("await Promise.all(itemQueries)"), "Item batches should execute concurrently");
  assert.ok(route.includes("const pickupCodeConcurrency = 8"), "Pickup-code D1 work must have bounded concurrency");
  assert.ok(route.includes("await Promise.all(orderBatch.map(async order => {"), "Pickup-code work should not run serially per order");
  assert.ok(route.includes("items: itemsByOrderId.get(order.id) || []"), "Each Store order must retain its own items");
  assert.ok(route.includes("ensureStorePickupCode(env, order, store.id, authResult.user.id)"), "Existing pickup-code authorization/recovery checks must remain in use");
});

test("Store /api/auth/me response includes the authoritative Store profile in one request", () => {
  const start = worker.indexOf('url.pathname === "/api/auth/me"');
  const end = worker.indexOf("// AUTHENTICATED SESSION REFRESH", start);
  assert.ok(start >= 0 && end > start, "Authenticated profile route missing");
  const route = worker.slice(start, end);
  assert.ok(route.includes('String(authResult.user.role || "").toLowerCase() === "store"'));
  assert.ok(route.includes("payload.store = {"));
  assert.ok(route.includes("FROM stores"));
  assert.ok(route.includes('"store/" + store.id + "/profile_settings'));
  assert.ok(route.includes("store_discount_percent"));
  assert.ok(route.includes("store_discount_min_order"));
});
