import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const migration = fs.readFileSync(path.resolve(here, "../migrations/0012_global_payout_payment_references.sql"), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Missing Worker route boundary: " + startMarker);
  return worker.slice(start, end);
}

test("Global payout reference migration is unique, normalized and backfills existing paid payouts", () => {
  assert.ok(migration.includes("CREATE TABLE IF NOT EXISTS payout_payment_references"));
  assert.ok(migration.includes("reference_norm TEXT PRIMARY KEY"));
  assert.ok(migration.includes("CHECK (payout_kind IN ('store','rider'))"));
  assert.ok(migration.includes("UNIQUE(payout_kind, payout_id)"));
  assert.ok(migration.includes("lower(trim(payment_reference))"));
  assert.ok(migration.includes("FROM store_payouts"));
  assert.ok(migration.includes("FROM rider_payout_requests"));
  assert.ok(migration.includes("INSERT OR IGNORE"));
});

test("Dedicated Rider payout review reserves payment reference in the same D1 batch", () => {
  const route = sliceBetween(
    "// PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW",
    "// PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW"
  );
  assert.ok(route.includes("FROM payout_payment_references WHERE reference_norm=lower(trim(?))"));
  assert.ok(route.includes("AND NOT EXISTS (SELECT 1 FROM payout_payment_references"));
  assert.ok(route.includes("INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)"));
  assert.ok(route.includes("env.DB.batch(statements)"));
  assert.ok(route.includes("This payment reference has already been used for another payout"));
});

test("Admin-created Store payouts use the shared reference ledger and atomically reserve UPI references", () => {
  const route = sliceBetween(
    'if (b.action === "store-payout-create")',
    'if (b.action === "payout-update")'
  );
  assert.ok(route.includes("FROM payout_payment_references WHERE reference_norm=lower(trim(?))"));
  assert.ok(route.includes("AND NOT EXISTS(\n                SELECT 1 FROM payout_payment_references"));
  assert.ok(route.includes("INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)"));
  assert.ok(route.includes("env.DB.batch(statements)"));
  assert.ok(route.includes("A valid 12-digit UPI reference is required"));
});

test("Generic Rider payout update uses the global reference ledger before marking paid", () => {
  const route = sliceBetween(
    'if (b.action === "payout-update")',
    'if (b.action === "cod-settlement-record")'
  );
  const rider = route.slice(route.indexOf('if(kind==="rider")'), route.indexOf('const payout=await env.DB.prepare("SELECT id,status FROM store_payouts'));
  assert.ok(rider.includes("NOT EXISTS (SELECT 1 FROM payout_payment_references"));
  assert.ok(rider.includes("INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)"));
  assert.ok(rider.includes("await env.DB.batch(statements)"));
});

test("Generic Store payout update only transitions reviewable states and rejects changes after terminal state", () => {
  const route = sliceBetween(
    'if (b.action === "payout-update")',
    'if (b.action === "cod-settlement-record")'
  );
  assert.ok(route.includes('if(["PAID","REJECTED"].includes(currentStatus))'));
  assert.ok(route.includes('if(!["PENDING","APPROVED","PROCESSING"].includes(currentStatus))'));
  assert.ok(route.includes("UPPER(status) IN ('PENDING','APPROVED','PROCESSING')"));
  assert.ok(route.includes("INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)"));
  assert.ok(route.includes("env.DB.batch(statements)"));
});
