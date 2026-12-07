import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function assignmentSection() {
  const start = worker.indexOf('if (url.pathname === "/api/admin/orders/assign-rider"');
  const end = worker.indexOf("// ADMIN: LIST RIDERS", start);
  assert.ok(start >= 0 && end > start, "Manual Rider assignment route must exist");
  return worker.slice(start, end);
}

test("Admin manual assignment operates on the complete checkout group, not one Store order", () => {
  const route = assignmentSection();
  for (const token of [
    "batch_group_id",
    "COALESCE(NULLIF(batch_group_id,''),id)=?",
    "const groupRows = groupQuery.results || []",
    "assignedOrderIds: ids",
    "assignedCount: ids.length"
  ]) assert.ok(route.includes(token), "Missing checkout-group assignment behavior: " + token);
  assert.ok(!route.includes("UPDATE orders SET rider_id = ?, updated_at = ? WHERE id = ?"),
    "The old single-order manual assignment must be removed");
});

test("Manual assignment rejects a checkout that has started, been picked up or delivered", () => {
  const route = assignmentSection();
  for (const token of [
    "CHECKOUT_GROUP_ALREADY_ACCEPTED",
    "row.rider_accepted_at != null",
    "row.pickup_verified_at != null",
    "cancellation_locked",
    '"picked_up","out_for_delivery","delivered"'
  ]) assert.ok(route.includes(token), "Missing progressed-checkout guard: " + token);
});

test("Every active child order must have assignable status and trusted payment state", () => {
  const route = assignmentSection();
  for (const token of [
    "CHECKOUT_GROUP_STATUS_NOT_ASSIGNABLE",
    "CHECKOUT_GROUP_PAYMENT_NOT_VERIFIED",
    '"placed","confirmed","preparing","ready_for_pickup"',
    '"cod","verified","paid","completed"'
  ]) assert.ok(route.includes(token), "Missing checkout status/payment guard: " + token);
});

test("COD restrictions apply only when the checkout contains a COD order", () => {
  const route = assignmentSection();
  assert.ok(route.includes("const hasCod = groupRows.some"));
  assert.ok(route.includes("if (hasCod && Number(rider.cod_assignment_restricted) === 1)"));
  assert.ok(route.includes("LOWER(?)!='cod' OR COALESCE(rp.cod_assignment_restricted,0)=0"));
});

test("All child assignments and audit events commit in one guarded D1 batch", () => {
  const route = assignmentSection();
  for (const token of [
    "const statements = []",
    "AND COALESCE(rider_id,'')=?",
    "rider_accepted_at IS NULL",
    "pickup_verified_at IS NULL",
    "COALESCE(cancellation_locked,0)=0",
    "INSERT INTO order_events",
    "RIDER_ADMIN_GROUP_ASSIGN_GUARD",
    "await env.DB.batch(statements)",
    "CHECKOUT_GROUP_ASSIGNMENT_CONFLICT"
  ]) assert.ok(route.includes(token), "Missing atomic assignment safeguard: " + token);
});
