import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Missing Worker route boundary: " + startMarker);
  return worker.slice(start, end);
}

const adminRoute = sliceBetween(
  'if (url.pathname === "/api/admin/riders"',
  "// ADMIN: RIDER KYC REVIEW QUEUE"
);
const riderCodRoute = sliceBetween(
  'if (url.pathname === "/api/rider/cod-settlements"',
  "// PHASE 11: RIDER SOS"
);
const riderSyncRoute = sliceBetween(
  'if (url.pathname === "/api/rider/sync"',
  '// ADMIN: STORE PARTNER APPLICATION REVIEW'
);
const adminActionsRoute = sliceBetween(
  'if (url.pathname === "/api/admin/actions"',
  'if (url.pathname === "/api/admin/dashboard-data"'
);

const explicitCodTokens = [
  "LOWER(COALESCE(payment_status,''))='cod'",
  "UPPER(COALESCE(payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')"
];

test("Admin Rider list counts only explicit COD orders in lifetime cash collection", () => {
  for (const token of [
    "AS cod_collected_paise",
    "AS cod_settled_paise",
    "AS cod_pending_paise",
    "LOWER(o.status)='delivered'",
    "LOWER(COALESCE(o.payment_status,''))='cod'",
    "UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')",
    "LOWER(c.status) IN ('verified','approved')",
    "LOWER(c.status)='pending'"
  ]) assert.ok(adminRoute.includes(token), "Missing authoritative COD aggregate: " + token);
  assert.ok(!adminRoute.includes("NOT IN ('UPI','WALLET')"),
    "Unknown/null payment methods must not be counted as COD");
  assert.ok(!adminRoute.includes("LIMIT 100"), "Lifetime COD aggregate must not be capped to latest order page");
  assert.ok(adminRoute.includes("rider_cod_settlement_allocations ca WHERE ca.order_id=o.id"),
    "Admin lifetime COD collection must retain fully settled COD orders");
});

test("Rider COD submission validates amount only against explicit COD orders", () => {
  assert.ok(riderCodRoute.includes("AS remaining_paise"));
  assert.ok(explicitCodTokens.every(token=>riderCodRoute.includes(token)),
    "Rider COD remittance limit must exclude legacy orders with unknown payment method");
  assert.ok(!riderCodRoute.includes("NOT IN ('UPI','WALLET')"));
  assert.ok(riderCodRoute.includes("riderCodRemainingBalanceSql()"),
    "COD balance must be based on order-level allocation rows, not lifetime settlement totals");
  assert.ok(riderCodRoute.includes("LOWER(status)='pending'"));
  assert.ok(!riderCodRoute.includes("SELECT SUM(total_paise) FROM orders"),
    "The old gross-minus-all-historical-settlements formula double-subtracts completed legacy COD orders");
});

test("Rider finance sync uses the same explicit COD definition as Admin and settlement validation", () => {
  assert.ok(riderSyncRoute.includes("AS cod_collected_paise"));
  assert.ok(explicitCodTokens.every(token=>riderSyncRoute.includes(token)));
  assert.ok(!riderSyncRoute.includes("NOT IN ('UPI','WALLET')"));
  assert.ok(riderSyncRoute.includes("AS cod_deposited_paise"));
  assert.ok(riderSyncRoute.includes("AS cod_pending_paise"));
  assert.ok(riderSyncRoute.includes("rider_cod_settlement_allocations ca WHERE ca.order_id=orders.id"),
    "Lifetime Rider COD collection must retain COD orders after payment_status becomes paid");
});

test("Admin COD handovers get unique references and cannot exceed the remaining COD balance", () => {
  const start = adminActionsRoute.indexOf('if (b.action === "cod-settlement-record")');
  const end = adminActionsRoute.indexOf('if (b.action === "cod-settlement")', start);
  assert.ok(start >= 0 && end > start, "Admin COD settlement record action is missing");
  const route = adminActionsRoute.slice(start, end);
  assert.ok(route.includes('("ADMIN_CASH_COLLECT_"+rid)'),
    "Each Admin cash handover must use its own unique reference");
  assert.ok(!route.includes('"ADMIN_CASH_COLLECT"'),
    "A shared constant payment reference would collide after the first handover");
  assert.ok(explicitCodTokens.every(token=>route.includes(token)),
    "Admin cash collection must count only explicit COD orders");
  assert.ok(route.includes("rider_cod_settlements") && route.includes("LOWER(status)='pending'"),
    "Pending COD remittances must reserve the outstanding cash balance");
  assert.ok(route.includes("riderCodRemainingBalanceSql()"),
    "Admin handover must use the same order-allocation-aware COD balance");
  assert.ok(route.includes("ADMIN_COD_SETTLEMENT_GUARD"),
    "Invalid or excessive cash handovers must roll back atomically");
});
