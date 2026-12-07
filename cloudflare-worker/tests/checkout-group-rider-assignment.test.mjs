import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function section(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, "Missing Worker section: " + startMarker);
  return worker.slice(start, end);
}

test("automatic dispatch pins every child Store order in a checkout group to one Rider", () => {
  const dispatch = section("async function dispatchUnassignedOrders", "export default {");
  for (const token of [
    "COALESCE(NULLIF(o.batch_group_id,''),o.id) AS dispatch_group_key",
    "const groups = new Map()",
    "SELECT DISTINCT rider_id FROM orders",
    "pinnedIds.length > 1",
    'console.warn("RIDER_DISPATCH_GROUP_CONFLICT"',
    "candidates.find(candidate => String(candidate.id) === pinnedIds[0])",
    "COALESCE(NULLIF(batch_group_id,''),id)=?",
    "rider_id IS NOT NULL AND rider_id<>'',",
    "AND rider_id IS NULL",
    "COUNT(DISTINCT COALESCE(NULLIF(active_order.batch_group_id,''),active_order.id))",
    "RIDER_GROUP_ASSIGN_GUARD",
    "rider.active_order_count = Number(rider.active_order_count || 0) + 1"
  ]) assert.ok(dispatch.includes(token), "Missing single-Rider checkout invariant: " + token);
  assert.ok(!dispatch.includes("chooseRiderCandidate(order, candidates)"),
    "The dispatcher must choose once per checkout group, not once per child Store order");
});

test("Rider pass expands the whole checkout group and rejects accepted or progressed trips", () => {
  const pass = section('if(url.pathname==="/api/rider/pass-orders"', "// RIDER: START THE DELIVERY LEG");
  for (const token of [
    "const groups=new Map()",
    "COALESCE(NULLIF(batch_group_id,''),id)=?",
    "rider_id IS NOT NULL AND rider_id<>''",
    "SELECT id,rider_id,status,batch_group_id,payment_status,rider_accepted_at,pickup_verified_at",
    "rows.some(row=>row.rider_id!==a.user.id)",
    "row.rider_accepted_at!=null",
    "row.pickup_verified_at!=null",
    '"picked_up","out_for_delivery","delivered"',
    "const includesCod=rows.some",
    "codSafeCandidates",
    "RIDER_PASS_GROUP_GUARD",
    "reassignedOrderIds:ids"
  ]) assert.ok(pass.includes(token), "Missing whole-checkout pass safeguard: " + token);
});

test("Admin cannot suspend or unapprove a Rider with accepted/picked-up work", () => {
  const admin = section('if (url.pathname === "/api/admin/riders/update"', "// ADMIN: RESET RIDER PASSWORD");
  for (const token of [
    "const disabling = approved === 0 || suspended === 1",
    "const blockedWork = await env.DB.prepare",
    "COALESCE(NULLIF(pinned.batch_group_id,''),pinned.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id)",
    "completed.rider_id=? AND LOWER(completed.status)='delivered'",
    "rider_accepted_at IS NOT NULL",
    "pickup_verified_at IS NOT NULL",
    "RIDER_HAS_ACCEPTED_ACTIVE_ORDERS",
    "return response({",
    "rider_accepted_at IS NULL AND pickup_verified_at IS NULL",
    "COALESCE(cancellation_locked,0)=0",
    "Admin disabled Rider; unaccepted order returned to dispatch"
  ]) assert.ok(admin.includes(token), "Missing Admin Rider-disable safeguard: " + token);
  assert.ok(!admin.includes("lower(status) NOT IN ('delivered','cancelled')"),
    "Admin must not indiscriminately unassign delivered/accepted/in-transit checkout work");
});
