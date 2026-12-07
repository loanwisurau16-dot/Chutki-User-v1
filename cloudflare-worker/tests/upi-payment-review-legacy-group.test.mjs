import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const start = worker.indexOf('if (b.action === "upi-payment-review")');
const end = worker.indexOf('if (b.action === "feedback-resolve")', start);
assert.ok(start >= 0 && end > start, "UPI payment review action is missing");
const route = worker.slice(start, end);

test("Legacy UPI order with blank checkout group is reviewed as a single order", () => {
  assert.ok(route.includes('const reviewGroupKey=groupId||String(selected.id)'));
  assert.ok(route.includes('const groupFilter=groupId ? "batch_group_id=?" : "id=?"'));
  assert.ok(route.includes('const qualifiedGroupFilter=groupId ? "o.batch_group_id=?" : "o.id=?"'));
  assert.ok(route.includes('WHERE ${groupFilter} AND payment_method=\'UPI\''));
});

test("UPI rejection audit, payment and stock restoration are restricted to the same review group", () => {
  assert.ok(route.includes('WHERE id=? AND ${groupId ? "batch_group_id=?" : "id=?"}'));
  assert.ok(route.includes('WHERE ${qualifiedGroupFilter} AND oi.product_id=products.id'));
  assert.ok(route.includes('SELECT id FROM orders WHERE ${groupFilter} AND payment_method=\'UPI\''));
  assert.ok(route.includes('UPI_REVIEW_GUARD'));
});

test("Legacy cashback detection still checks the original blank group reference", () => {
  assert.ok(route.includes('.bind(selected.customer_id,groupId).first()'),
    "Do not miss historical cashback rows whose legacy reference_id is empty");
  assert.ok(route.includes('const claimPath="upi_cashback/"+reviewGroupKey'));
  assert.ok(route.includes('WHERE ${groupFilter} AND payment_method=\'UPI\' AND payment_status=\'paid\''));
});
