import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function routeBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Required Worker route section is missing");
  return worker.slice(start, end);
}

test("Customer cannot create multiple active or approved refunds for one order", () => {
  const route = routeBetween(
    'if (action === "refund_request")',
    'if (action === "feedback")'
  );
  assert.ok(route.includes("INSERT INTO admin_documents"));
  assert.ok(route.includes("SELECT ?,?,?,?,?"));
  assert.ok(route.includes("WHERE NOT EXISTS"), "Refund uniqueness must be enforced by the insert statement");
  assert.ok(route.includes("refund_requests/%"));
  assert.ok(route.includes("json_extract(existing.value_json,'$.orderId')"));
  assert.ok(route.includes("IN ('REQUESTED','APPROVED')"));
  assert.ok(route.includes("created.meta?.changes"), "Duplicate refund requests must return a conflict");
  assert.ok(route.includes("orderId,uid"), "Refund request is still scoped to the owning customer");
  assert.ok(route.includes("deliveredCod"));
  assert.ok(route.includes("eligibleRefund"));
  assert.ok(route.includes('(orderStatus==="cancelled" && settledPayment)'));
  assert.ok(route.includes("Refund requests are available only for delivered orders"));
});

test("Admin approval cannot credit the same order twice or exceed the original order total", () => {
  const route = routeBetween(
    'if (b.action === "customer-refund-review")',
    'if (b.action === "wallet-adjust")'
  );
  assert.ok(route.includes("EXISTS(\n                    SELECT 1 FROM orders"));
  assert.ok(route.includes("AND customer_id=? AND total_paise=?"),
    "Refund approval must verify customer, order and original amount");
  assert.ok(route.includes("LOWER(status)='delivered'"));
  assert.ok(route.includes("LOWER(payment_status) IN ('paid','verified','completed')"));
  assert.ok(route.includes("LOWER(payment_status)='cod'"));
  assert.ok(route.includes("LOWER(status)='cancelled' AND LOWER(payment_status) IN ('paid','verified','completed')"));
  assert.ok(route.includes("existing.path<>?"));
  assert.ok(route.includes(")='APPROVED'"), "An already approved refund for the same order must block approval");
  assert.ok(route.includes("wt.reference_type='CUSTOMER_REFUND'"),
    "An existing customer refund wallet credit must block another refund approval");
  assert.ok(route.includes("WHERE changes()=1"),
    "Wallet credit must remain conditional on the refund status update");
});
