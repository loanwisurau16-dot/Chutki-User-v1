import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function riderSyncSection() {
  const start = worker.indexOf('if (url.pathname === "/api/rider/sync" && request.method === "GET")');
  const end = worker.indexOf("// RIDER KYC:", start);
  assert.ok(start >= 0 && end > start, "Rider sync route boundaries must exist");
  return worker.slice(start, end);
}

test("Rider initial sync batches order items instead of querying once per order", () => {
  const sync = riderSyncSection();
  assert.ok(sync.includes("const riderOrderRows=orderRows.results||[];"), "Rider order rows should be captured once");
  assert.ok(sync.includes("const orderItemsById=new Map();"), "Order items should be grouped by order ID");
  assert.ok(sync.includes("FROM order_items WHERE order_id IN (${placeholders})"), "All returned order items should be fetched using one parameterized IN query");
  assert.ok(sync.includes(".bind(...orderIds).all()"), "Order IDs must be safely bound as parameters");
  assert.ok(sync.includes("orderItemsById.get(String(o.id))||[]"), "Each order must preserve its own item list");

  const loopStart = sync.indexOf("for(const o of riderOrderRows){");
  const loopEnd = sync.indexOf("const payouts=", loopStart);
  assert.ok(loopStart >= 0 && loopEnd > loopStart, "Order response mapping loop must exist");
  const orderLoop = sync.slice(loopStart, loopEnd);
  assert.ok(orderLoop.includes("items:items"), "Rider sync must return the already-built item array");
  assert.ok(!orderLoop.includes("items:items.results"), "Do not read a nonexistent results property from the item array");
  assert.ok(!orderLoop.includes("await env.DB.prepare("), "The per-order mapping loop must not perform sequential D1 queries");
});
