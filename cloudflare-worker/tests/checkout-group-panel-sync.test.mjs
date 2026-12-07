import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function route(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, "Missing Worker route: " + startMarker);
  return worker.slice(start, end);
}

const groupCountSql = "checkout_store_count";

test("Rider sync sends the authoritative D1 checkout group id used by TripGroup", () => {
  const sync = route('if (url.pathname === "/api/rider/sync"', "// RIDER KYC:");
  assert.ok(sync.includes("o.batch_group_id"), "Rider D1 query must select batch_group_id");
  assert.ok(sync.includes("batchGroupId:String(o.batch_group_id||o.id)"), "Every Rider order must expose a stable batchGroupId, including legacy fallback");
});

test("Store order response exposes the shared checkout group and active Store-order count", () => {
  const store = route('url.pathname === "/api/store/orders"', "// STORE: MARK ORDER READY FOR PICKUP");
  assert.ok(store.includes("o.batch_group_id"), "Store D1 query must select batch_group_id");
  assert.ok(store.includes(groupCountSql), "Store response must include active child-order count");
});

test("Admin order response exposes the shared checkout group and active Store-order count", () => {
  const admin = route('url.pathname === "/api/admin/orders"', "// ADMIN: FULL-LEDGER FINANCIAL SUMMARY");
  assert.ok(admin.includes("o.batch_group_id"), "Admin D1 query must select batch_group_id");
  assert.ok(admin.includes(groupCountSql), "Admin response must include active child-order count");
});
