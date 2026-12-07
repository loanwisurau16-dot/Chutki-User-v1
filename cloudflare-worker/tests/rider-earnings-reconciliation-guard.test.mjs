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
