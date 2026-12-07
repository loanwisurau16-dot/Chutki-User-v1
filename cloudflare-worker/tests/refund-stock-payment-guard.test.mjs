import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Missing Worker route boundary: " + startMarker);
  return worker.slice(start, end);
}

const adminActions = sliceBetween(
  'if (url.pathname === "/api/admin/actions"',
  'if (url.pathname === "/api/admin/dashboard-data"'
);
const cancel = sliceBetween(
  'if (b.action === "order-cancel-refund")',
  'if (b.action === "order-note-update")'
);
const review = sliceBetween(
  'if (b.action === "customer-refund-review")',
  'if (b.action === "wallet-adjust")'
);

test("Admin cannot issue a wallet refund for an unpaid COD or uncollected order", () => {
  assert.ok(cancel.includes("if(refund)"));
  assert.ok(cancel.includes('!["paid","verified","completed"].includes(paymentStatus)'));
  assert.ok(cancel.includes("Refund blocked: this order has no confirmed prepaid collection"));
  assert.ok(cancel.includes("COD orders cannot be refunded before delivery confirmation"));
});

test("Admin cancellation after verified pickup does not restock Store inventory automatically", () => {
  assert.ok(cancel.includes("pickup_verified_at,cancellation_locked"));
  assert.ok(cancel.includes("const restoreInventory=Number(order.cancellation_locked||0)!==1"));
  assert.ok(cancel.includes("!order.pickup_verified_at"));
  assert.ok(cancel.includes('!["picked_up","out_for_delivery"].includes(orderStatus)'));
  const stockStart = cancel.indexOf('if(restoreInventory)');
  const stockEnd = cancel.indexOf("if (refund)", stockStart);
  assert.ok(stockStart >= 0 && stockEnd > stockStart, "Inventory restore must be gated by the pre-pickup check");
  assert.ok(cancel.slice(stockStart, stockEnd).includes("UPDATE products"));
  assert.ok(cancel.includes("inventoryRestored:restoreInventory"));
});

test("Refund approval rechecks eligible order payment state inside the atomic status update", () => {
  assert.ok(review.includes("LOWER(status)='delivered'"));
  assert.ok(review.includes("LOWER(payment_status) IN ('paid','verified','completed')"));
  assert.ok(review.includes("LOWER(payment_status)='cod'"));
  assert.ok(review.includes("LOWER(status)='cancelled' AND LOWER(payment_status) IN ('paid','verified','completed')"));
  assert.ok(review.includes("WHERE changes()=1"));
  assert.ok(review.includes("SET payment_status='refunded'"));
  assert.ok(review.includes("reference_type='CUSTOMER_REFUND'"));
  assert.ok(review.includes("CUSTOMER_REFUND_ORDER_GUARD"));
  assert.ok(review.includes("wallet_accounts.balance_paise+excluded.balance_paise"));
  assert.ok(review.includes("out[3]?.meta?.changes"));
});
