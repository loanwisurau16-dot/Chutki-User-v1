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
const codBalanceHelper = sliceBetween(
  "function riderCodRemainingBalanceSql()",
  "async function getRiderPaymentLimits"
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
  assert.ok(riderCodRoute.includes("riderCodRemainingBalanceSql()"),
    "Rider COD remittance limit must use the shared allocation-aware balance");
  assert.ok(codBalanceHelper.length > 0);
  assert.ok(codBalanceHelper.includes("LOWER(COALESCE(o.payment_status,''))='cod'") &&
    codBalanceHelper.includes("UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')"),
    "The shared COD balance must identify COD orders explicitly");
  assert.ok(codBalanceHelper.includes("rider_cod_settlement_allocations"));
  assert.ok(codBalanceHelper.includes("settled.status"));
  assert.ok(codBalanceHelper.includes("linked.order_id=o.id"),
    "Legacy orders remain identifiable after their payment_status changes to paid");
  assert.ok(codBalanceHelper.includes("c.amount_paise") && codBalanceHelper.includes("a.settlement_id=c.id"),
    "Only the unallocated part of legacy verified settlements is deducted");
  assert.ok(!riderCodRoute.includes("SELECT SUM(total_paise) FROM orders"),
    "The old lifetime aggregate must not be double-subtracted");
  assert.ok(codBalanceHelper.includes("LOWER(status)='pending'"),
    "Pending COD remittances must reserve the outstanding cash balance");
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
  assert.ok(route.includes("riderCodRemainingBalanceSql()"),
    "Admin handover must use the same order-allocation-aware COD balance");
  assert.ok(codBalanceHelper.includes("rider_cod_settlements") && codBalanceHelper.includes("LOWER(status)='pending'"),
    "Pending COD remittances must reserve the outstanding cash balance");
  assert.ok(codBalanceHelper.includes("LOWER(COALESCE(o.payment_status,''))='cod'") &&
    codBalanceHelper.includes("UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')"),
    "Admin cash collection must count only explicit COD orders");
  assert.ok(route.includes("ADMIN_COD_SETTLEMENT_GUARD"),
    "Invalid or excessive cash handovers must roll back atomically");
});

test("Admin COD settlement verified_by uses the Admin users.id foreign key, not email", () => {
  const recordStart = adminActionsRoute.indexOf('if (b.action === "cod-settlement-record")');
  const reviewStart = adminActionsRoute.indexOf('if (b.action === "cod-settlement")', recordStart);
  const restrictionStart = adminActionsRoute.indexOf('if (b.action === "rider-cod-restriction")', reviewStart);
  assert.ok(recordStart >= 0 && reviewStart > recordStart, "Admin COD record action must exist");
  assert.ok(restrictionStart > reviewStart, "Legacy pending COD review action must exist");

  const recordRoute = adminActionsRoute.slice(recordStart, reviewStart);
  const reviewRoute = adminActionsRoute.slice(reviewStart, restrictionStart);
  assert.ok(recordRoute.includes("verified_by,verified_at,created_at,updated_at"),
    "Admin recorded settlement must persist the verified_by column");
  assert.ok(recordRoute.includes("actor.id,now,now,now,riderId"),
    "verified_by must bind the authenticated Admin users.id foreign key");
  assert.ok(!recordRoute.includes("actor.email||actor.id"),
    "Admin email must never be written into the users.id foreign-key column");
  assert.ok(reviewRoute.includes(".bind(dbStatus,note(b.adminNote),actor.id,dbStatus,now,now,sid)"),
    "Legacy pending settlement review must also store the Admin users.id");
  assert.ok(!reviewRoute.includes("actor.email||actor.id"),
    "Legacy review must not write Admin email to verified_by");
});
