import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const migration = fs.readFileSync(path.resolve(here, "../migrations/0013_rider_cod_settlement_order_allocations.sql"), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Missing Worker route boundary: " + startMarker);
  return worker.slice(start, end);
}

const helper = sliceBetween(
  "// Allocate a verified Rider COD handover against the oldest delivered COD orders.",
  "async function getRiderPaymentLimits(env)"
);
const adminActions = sliceBetween(
  'if (url.pathname === "/api/admin/actions"',
  'if (url.pathname === "/api/admin/dashboard-data"'
);
const dedicatedCodReview = sliceBetween(
  'if (url.pathname === "/api/admin/rider-cod-settlements"',
  "// PHASE 11: ADMIN SOS QUEUE / REVIEW"
);

test("COD settlement allocation schema has unique, positive, order-level links", () => {
  assert.ok(migration.includes("CREATE TABLE IF NOT EXISTS rider_cod_settlement_allocations"));
  assert.ok(migration.includes("settlement_id TEXT NOT NULL REFERENCES rider_cod_settlements"));
  assert.ok(migration.includes("order_id TEXT NOT NULL REFERENCES orders"));
  assert.ok(migration.includes("amount_paise INTEGER NOT NULL CHECK (amount_paise > 0)"));
  assert.ok(migration.includes("UNIQUE(settlement_id,order_id)"));
});

test("Legacy pending/null-method orders qualify only without gateway or transaction evidence", () => {
  const predicate = sliceBetween(
    "function riderCodOrderPredicateSql(",
    "// Allocate a verified Rider COD handover"
  );
  assert.ok(predicate.includes("payment_status,''))='pending'"), "legacy COD is only for old pending orders");
  assert.ok(predicate.includes("payment_method,'')),'') IS NULL"), "legacy COD requires a missing payment method");
  assert.ok(predicate.includes("transaction_id,'')),'') IS NULL"), "legacy COD must reject transaction references");
  assert.ok(predicate.includes("payment_reference,'')),'') IS NULL"), "legacy COD must reject payment references");
  assert.ok(predicate.includes("NOT EXISTS (") && predicate.includes("legacy_payment.order_id="),
    "legacy COD must reject orders with a gateway payment record");
});

test("Verified COD handovers allocate oldest delivered COD orders in exact paise", () => {
  assert.ok(helper.includes("ORDER BY o.created_at ASC,o.id ASC"));
  assert.ok(helper.includes("MIN("));
  assert.ok(helper.includes("o.total_paise-COALESCE"));
  assert.ok(helper.includes("s.amount_paise-COALESCE"));
  assert.ok(helper.includes("WHERE a.settlement_id=s.id"));
  assert.ok(helper.includes("COD_ALLOC_GUARD"));
  assert.ok(helper.includes("rider_cod_settlement_allocations"));
});

test("A fully allocated COD order becomes paid only when it has not already been refunded", () => {
  assert.ok(helper.includes("SET payment_status='paid'"));
  assert.ok(helper.includes("LOWER(COALESCE(payment_status,''))<>'refunded'"),
    "Late COD handover must not move a refunded order back into the Store payable ledger");
  assert.ok(helper.includes("total_paise<=COALESCE"));
  assert.ok(helper.includes("WHERE rider_id=?"));
  assert.ok(helper.includes("LOWER(status)='delivered'"));
});

test("Both Admin verification routes and direct cash handovers use the same allocation helper", () => {
  const directRecord = adminActions.slice(
    adminActions.indexOf('if (b.action === "cod-settlement-record")'),
    adminActions.indexOf('if (b.action === "cod-settlement")')
  );
  const review = adminActions.slice(
    adminActions.indexOf('if (b.action === "cod-settlement")'),
    adminActions.indexOf('if (b.action === "rider-cod-restriction")')
  );
  assert.ok(directRecord.includes("appendCodSettlementAllocationStatements(env,statements,rid,riderId,amount,now)"));
  assert.ok(review.includes("appendCodSettlementAllocationStatements(env,statements,sid,settlement.rider_id"));
  assert.ok(dedicatedCodReview.includes("appendCodSettlementAllocationStatements(env,statements,id,settlement.rider_id"));
  assert.ok(review.includes("Only pending COD settlements can be reviewed"));
});

test("COD allocation is reconciled before Admin review can complete", () => {
  assert.ok(helper.includes(") <> COALESCE(("));
  assert.ok(helper.includes("WHERE id=? AND LOWER(status)='verified'"));
  assert.ok(dedicatedCodReview.includes("env.DB.batch(statements)"));
  assert.ok(adminActions.includes("env.DB.batch(statements)"));
});
