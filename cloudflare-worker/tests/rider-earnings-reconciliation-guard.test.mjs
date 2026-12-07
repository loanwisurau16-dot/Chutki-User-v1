import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

const start = worker.indexOf('if (b.action === "rider-earnings-reconcile")');
const end = worker.indexOf('if (b.action === "wallet-request-review")', start);
assert.ok(start >= 0 && end > start, "Rider earnings reconciliation route is missing");
const route = worker.slice(start, end);

test("Standalone Rider earnings reconciliation cannot undercut the published Admin minimum", () => {
  assert.ok(route.includes("const earningConfig=await getRiderEarningConfig(env)"));
  assert.ok(route.includes("amountPaise<earningConfig.minimumPaise"));
  assert.ok(route.includes('code:"RIDER_EARNING_BELOW_MINIMUM"'));
  assert.ok(route.includes("minimumPaise:earningConfig.minimumPaise"));
});

test("Per-order reconciliation cannot apply the minimum separately to every Store in a multi-Store checkout", () => {
  assert.ok(route.includes("o.batch_group_id"));
  assert.ok(route.includes("checkout_group_order_count"));
  assert.ok(route.includes("grouped.batch_group_id=o.batch_group_id"));
  assert.ok(route.includes("Number(candidate.checkout_group_order_count||0)>1"));
  assert.ok(route.includes('code:"RIDER_TRIP_RECONCILIATION_REQUIRED"'));
  assert.ok(route.includes("minimum earning is applied once, not once per Store"));
});

test("Reconciliation remains limited to real Rider-delivered orders with no prior earnings row", () => {
  assert.ok(route.includes("LOWER(o.status)='delivered'"));
  assert.ok(route.includes("NOT EXISTS(SELECT 1 FROM delivery_earnings de WHERE de.order_id=o.id)"));
  assert.ok(route.includes("LOWER(actor.role)='rider'"));
  assert.ok(route.includes("LOWER(oe.old_status)='picked_up'"));
  assert.ok(route.includes("LOWER(oe.new_status)='delivered'"));
  assert.ok(route.includes("savedEarning>0 && savedEarning!==amountPaise"));
  assert.ok(route.includes("await env.DB.batch(statements)"));
});


const dashboardStart = worker.indexOf('if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET")');
const dashboardEnd = worker.indexOf('Could not load Admin dashboard data from D1', dashboardStart);
assert.ok(dashboardStart >= 0 && dashboardEnd > dashboardStart, "Admin dashboard-data route is missing");
const dashboard = worker.slice(dashboardStart, dashboardEnd);

test("Admin unreconciled Rider earning rows expose authoritative checkout group metadata", () => {
  assert.ok(dashboard.includes("COALESCE(NULLIF(o.batch_group_id,''),o.id) AS batch_group_id"));
  assert.ok(dashboard.includes("AS checkout_group_order_count"));
  assert.ok(dashboard.includes("grouped.customer_id=o.customer_id"));
  assert.ok(dashboard.includes("grouped.batch_group_id=o.batch_group_id"));
  assert.ok(dashboard.includes("CASE WHEN COALESCE(o.batch_group_id,'')='' THEN 1"));
});

test("Group metadata counts every child order, matching the Worker reconciliation guard", () => {
  const queryStart = dashboard.indexOf("COALESCE(NULLIF(o.batch_group_id,''),o.id) AS batch_group_id");
  const queryEnd = dashboard.indexOf("AS has_delivery_coordinates", queryStart);
  assert.ok(queryStart >= 0 && queryEnd > queryStart, "Unreconciled Rider query must include group metadata before evidence fields");
  const groupProjection = dashboard.slice(queryStart, queryEnd);
  assert.ok(groupProjection.includes("(SELECT COUNT(*) FROM orders grouped"));
  assert.ok(groupProjection.includes("grouped.customer_id=o.customer_id"));
  assert.ok(groupProjection.includes("grouped.batch_group_id=o.batch_group_id"));
});
