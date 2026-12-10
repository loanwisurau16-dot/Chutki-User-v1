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

test("Dedicated Rider payout endpoint refuses to pay when allocated earnings differ from requested amount", () => {
  const route = sliceBetween(
    "// PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW",
    "// PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW"
  );
  assert.ok(route.includes("SELECT id, status, amount_paise FROM rider_payout_requests"),
    "The payout request amount must be loaded from D1");
  assert.ok(route.includes("const allocatedTotal = (allocations.results || []).reduce("));
  assert.ok(route.includes("allocatedTotal !== Number(payout.amount_paise)"),
    "Dedicated payout must not pay an under/over-allocated request");
  assert.ok(route.includes("Payout allocations do not exactly match the requested amount"));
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

test("Generic UPI payout update accepts exactly 12 numeric UTR digits", () => {
  const route = sliceBetween(
    'if (b.action === "payout-update")',
    'if (b.action === "cod-settlement-record")'
  );
  const validator = String.raw`if(status==="PAID" && mode==="UPI" && !/^\\d{12}$/.test(paymentReference))`;
  assert.ok(route.includes(validator), "UPI payout validation must use a single-escaped digit matcher");
  const twelveDigits = String.raw`/^\\d{12}$/`;
  const matcher = new RegExp(twelveDigits.slice(1, -1));
  assert.equal(matcher.test("634489670672"), true, "A valid 12-digit UTR must pass");
  assert.equal(matcher.test("63448967067"), false, "An 11-digit reference must fail");
  assert.equal(matcher.test("6344896706723"), false, "A 13-digit reference must fail");
  assert.equal(matcher.test("63448967A672"), false, "A non-numeric reference must fail");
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

test("Rider payout rejection cannot delete allocations after a concurrent payment wins", () => {
  const dedicated = sliceBetween(
    "// PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW",
    "// PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW"
  );
  const start = dedicated.indexOf("const rejectStatements = [");
  const end = dedicated.indexOf("        return response({ success: true, message:", start);
  assert.ok(start >= 0 && end > start, "Dedicated Rider reject transaction is missing");
  const block = dedicated.slice(start, end);
  const update = block.indexOf("SET status = 'rejected'");
  const sentinel = block.indexOf("WHERE id=? AND changes()!=1");
  const deleteAllocations = block.indexOf("DELETE FROM rider_payout_allocations");
  const deleteParts = block.indexOf("DELETE FROM rider_payout_allocation_parts");
  assert.ok(update >= 0 && sentinel > update, "Reject must assert the payout state transition before deleting allocations");
  assert.ok(deleteAllocations > sentinel && deleteParts > deleteAllocations,
    "Allocation deletion must only run after the guarded status update");
  assert.ok(block.includes("env.DB.batch(rejectStatements)"), "Reject update and allocation deletes must be atomic");

  const generic = sliceBetween(
    'if (b.action === "payout-update")',
    'if (b.action === "cod-settlement-record")'
  );
  const rejectStart = generic.indexOf('if(status==="REJECTED")');
  const rejectEnd = generic.indexOf("const updated=await env.DB.prepare", rejectStart);
  assert.ok(rejectStart >= 0 && rejectEnd > rejectStart, "Generic Rider reject branch is missing");
  const branch = generic.slice(rejectStart, rejectEnd);
  const genericUpdate = branch.indexOf("SET status='rejected'");
  const genericSentinel = branch.indexOf("WHERE id=? AND changes()!=1");
  const genericDelete = branch.indexOf("DELETE FROM rider_payout_allocations");
  assert.ok(genericUpdate >= 0 && genericSentinel > genericUpdate && genericDelete > genericSentinel,
    "Generic reject must guard the update before removing reserved earning allocations");
  assert.ok(branch.includes("Payout changed; refresh and retry"));
});
