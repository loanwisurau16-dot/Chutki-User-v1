import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worker = fs.readFileSync(path.join(root, "src/index.js"), "utf8");

function rejectRoute() {
  const start = worker.indexOf('if (url.pathname === "/api/store/orders/reject"');
  const end = worker.indexOf("// STORE: PRODUCT IMAGE UPLOAD", start);
  assert.ok(start >= 0 && end > start, "Store reject route must exist");
  return worker.slice(start, end);
}

test("Store rejection is idempotent after a committed cancellation", () => {
  const route = rejectRoute();
  const alreadyRejectedAt = route.indexOf('already_rejected: true');
  const batchAt = route.indexOf("const results = await env.DB.batch");
  assert.ok(route.includes("cancelled_by,cancel_reason"), "Reject lookup must read cancellation actor");
  assert.ok(route.includes('String(order.status || "").toLowerCase() === "cancelled"'));
  assert.ok(route.includes('String(order.cancelled_by || "").toLowerCase() === "store"'));
  assert.ok(alreadyRejectedAt >= 0 && batchAt > alreadyRejectedAt,
    "Already-cancelled Store orders must return success before any stock/event batch runs");
  assert.ok(route.includes("inventoryRestored: true"));
});

test("Store order delta and snapshot expose cancellation actor for client reconciliation", () => {
  assert.ok(worker.includes("o.cancel_reason,o.cancelled_by,o.created_at,o.updated_at"),
    "Incremental order payload must include cancelled_by");
  assert.ok(worker.includes("        o.cancelled_by,\n        o.created_at,"),
    "Full order snapshot must include cancelled_by");
});
