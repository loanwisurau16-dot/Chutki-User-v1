import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { chooseRiderCandidate, haversineKm } from "../src/rider-dispatch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Expected source section: " + startMarker);
  return source.slice(start, end);
}

test("Rider dispatch chooses lower active workload before distance", () => {
  const selected = chooseRiderCandidate(
    { store_lat: 26.0, store_lng: 90.0 },
    [
      { id: "near-busy", latitude: 26.001, longitude: 90.001, active_order_count: 3 },
      { id: "far-free", latitude: 26.2, longitude: 90.2, active_order_count: 0 }
    ]
  );
  assert.equal(selected.id, "far-free");
});

test("Rider dispatch chooses nearest Rider when workloads are equal", () => {
  const selected = chooseRiderCandidate(
    { store_lat: 26.0, store_lng: 90.0 },
    [
      { id: "far", latitude: 26.1, longitude: 90.1, active_order_count: 1 },
      { id: "near", latitude: 26.001, longitude: 90.001, active_order_count: 1 }
    ]
  );
  assert.equal(selected.id, "near");
  assert.ok(haversineKm(26, 90, 26.001, 90.001) < haversineKm(26, 90, 26.1, 90.1));
});

test("Rider dispatch ignores missing or impossible GPS coordinates", () => {
  const selected = chooseRiderCandidate(
    { store_lat: 26.0, store_lng: 90.0 },
    [
      { id: "missing", latitude: null, longitude: null, active_order_count: 0 },
      { id: "invalid", latitude: 400, longitude: 90, active_order_count: 0 },
      { id: "valid", latitude: 26.01, longitude: 90.01, active_order_count: 4 }
    ]
  );
  assert.equal(selected.id, "valid");
  assert.equal(chooseRiderCandidate({}, [{ id: "no-gps", latitude: null, longitude: null }]), null);
  assert.equal(chooseRiderCandidate({}, []), null);
});

test("COD restriction blocks COD orders but not verified prepaid orders", () => {
  const restricted = {
    id: "cod-restricted",
    latitude: 26.0,
    longitude: 90.0,
    active_order_count: 0,
    cod_assignment_restricted: 1
  };
  const codEligible = chooseRiderCandidate(
    { store_lat: 26.0, store_lng: 90.0, payment_status: "cod" },
    [restricted]
  );
  const prepaidEligible = chooseRiderCandidate(
    { store_lat: 26.0, store_lng: 90.0, payment_status: "verified" },
    [restricted]
  );
  assert.equal(codEligible, null);
  assert.equal(prepaidEligible.id, "cod-restricted");
});

test("D1 dispatcher gates paid state, Store state, online status and account restrictions", () => {
  const dispatch = section(worker, "async function dispatchUnassignedOrders", "export default {");
  for (const guard of [
    "o.rider_id IS NULL",
    "('confirmed','preparing','ready_for_pickup')",
    "('cod','verified','paid','completed')",
    "COALESCE(rp.approved,0)=1",
    "COALESCE(rp.suspended,0)=0",
    "COALESCE(rp.online,0)=1",
    "datetime(rp.last_seen)>=datetime('now','-30 seconds')",
    "u.email_verified_at IS NOT NULL",
    "COALESCE(u.email_verification_required,0)=0",
    "LOWER(?)!='cod' OR COALESCE(rp.cod_assignment_restricted,0)=0",
    "AND rider_id IS NULL"
  ]) assert.ok(dispatch.includes(guard), "Missing dispatch safety guard: " + guard);
});

test("Store confirmation and Ready-for-Pickup both trigger automatic assignment", () => {
  const storeStatus = section(worker,
    'if (url.pathname === "/api/store/orders/status"',
    "// STORE: REJECT ORDER BEFORE PICKUP ONLY");
  const ready = section(worker,
    'url.pathname === "/api/store/orders/ready-for-pickup"',
    "// RIDER: VERIFY STORE-ISSUED RANDOM PICKUP CODE");
  assert.ok(storeStatus.includes("dispatchUnassignedOrders(env)"));
  assert.ok(ready.includes("dispatchUnassignedOrders(env)"));
});

test("Rider online and fresh GPS heartbeat retry unassigned orders", () => {
  const duty = section(worker,
    'if (url.pathname === "/api/rider/status"',
    "// PHASE 11: CUSTOMER RATES A COMPLETED RIDER DELIVERY");
  const gps = section(worker,
    'url.pathname === "/api/rider/location"',
    "// PHASE 11: RIDER PAYOUT REQUESTS");
  assert.ok(duty.includes("if (body.online) await dispatchUnassignedOrders(env)"));
  assert.ok(gps.includes("await dispatchUnassignedOrders(env)"));
});

test("verified Paytm, FamGateway and manual UPI payment paths retry dispatch", () => {
  const paytm = section(worker, "async function syncPaytmPayment", "async function createPaytmTransaction");
  const fam = section(worker, "async function syncFamGatewayPayment", "async function verifyFamGatewayWebhookSignature");
  const upi = section(worker, 'if (b.action === "upi-payment-review")', 'if (b.action === "feedback-resolve")');
  assert.ok(paytm.includes("await dispatchUnassignedOrders(env)"));
  assert.ok(fam.includes("await dispatchUnassignedOrders(env)"));
  assert.ok(upi.includes("approve ? await dispatchUnassignedOrders(env)"));
});
