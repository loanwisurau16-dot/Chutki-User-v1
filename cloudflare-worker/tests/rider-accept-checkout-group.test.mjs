import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function acceptRoute() {
  const start = worker.indexOf('if(url.pathname==="/api/rider/accept-orders"');
  const end = worker.indexOf("// RIDER: PASS A PRE-PICKUP TRIP", start);
  assert.ok(start >= 0 && end > start, "Rider checkout acceptance route must exist");
  return worker.slice(start, end);
}

test("Rider acceptance requires every active child order in a multi-Store checkout", () => {
  const route = acceptRoute();
  for (const token of [
    "const groups=new Map()",
    "COALESCE(NULLIF(batch_group_id,''),id)=?",
    "const missingIds=rows.filter(row=>!requestedIds.has(String(row.id)))",
    "CHECKOUT_GROUP_INCOMPLETE",
    "missingOrderIds:missingIds",
    "const expandedIds=[...groups.values()].flatMap"
  ]) assert.ok(route.includes(token), "Missing whole-checkout acceptance guard: " + token);
});

test("Rider acceptance rejects split ownership and inconsistent partial acceptance", () => {
  const route = acceptRoute();
  for (const token of [
    "CHECKOUT_GROUP_ASSIGNMENT_CONFLICT",
    "CHECKOUT_GROUP_ACCEPTANCE_CONFLICT",
    "row.pickup_verified_at!=null",
    "Number(row.cancellation_locked||0)===1",
    "CHECKOUT_GROUP_NOT_ACCEPTABLE"
  ]) assert.ok(route.includes(token), "Missing checkout acceptance-state guard: " + token);
});

test("Concurrent duplicate acceptance only reports success after confirming the complete group belongs to this Rider", () => {
  const route = acceptRoute();
  for (const token of [
    "const reconcileConcurrentAcceptance=async()=>",
    "SELECT id,rider_id,status,batch_group_id,payment_status,rider_accepted_at",
    "const expectedIds=group.rows.map(row=>String(row.id)).sort()",
    "const currentIds=rows.map(row=>String(row.id)).sort()",
    "currentIds.some((id,index)=>id!==expectedIds[index])",
    "String(row.rider_id||'')!==String(a.user.id)",
    "row.rider_accepted_at==null",
    "concurrentAcceptance:true",
    "CHECKOUT_GROUP_ACCEPTANCE_RACE"
  ]) assert.ok(route.includes(token), "Missing safe concurrent-acceptance reconciliation: " + token);
  assert.ok(
    route.indexOf("const reconciled=await reconcileConcurrentAcceptance()") >
      route.indexOf("const results=await env.DB.batch(statements)"),
    "Concurrent success must be checked only after the atomic acceptance batch conflicts"
  );
});

test("Repeated acceptance is idempotent and never overwrites an accepted timestamp", () => {
  const route = acceptRoute();
  for (const token of [
    "alreadyAcceptedGroups.length===groups.size",
    "alreadyAccepted:true",
    "rider_accepted_at IS NULL",
    "RIDER_ACCEPT_GROUP_GUARD",
    "env.DB.batch(statements)"
  ]) assert.ok(route.includes(token), "Missing idempotent/atomic acceptance guard: " + token);
  assert.ok(!route.includes("RIDER_ACCEPT_GUARD"), "Old per-request acceptance guard must be removed");
});
