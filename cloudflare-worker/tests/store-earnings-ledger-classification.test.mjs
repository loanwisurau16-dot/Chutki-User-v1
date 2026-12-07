import test from "node:test";
import assert from "node:assert/strict";
import { classifyStoreEarningsLedgerStatus } from "../src/store-earnings-ledger.mjs";

test("non-terminal Store orders remain IN_PROGRESS instead of being marked reversed", () => {
  for (const status of ["placed", "confirmed", "preparing", "ready_for_pickup", "out_for_delivery"]) {
    assert.equal(classifyStoreEarningsLedgerStatus({ status, payment_status: "cod" }), "IN_PROGRESS", status);
  }
});

test("delivered Store orders require a settled payment before becoming active", () => {
  for (const payment_status of ["pending", "cod", "pending_verification", "failed"]) {
    assert.equal(classifyStoreEarningsLedgerStatus({ status: "delivered", payment_status }), "PENDING_PAYMENT", payment_status);
  }
  for (const payment_status of ["paid", "verified", "completed"]) {
    assert.equal(classifyStoreEarningsLedgerStatus({ status: "delivered", payment_status }), "ACTIVE", payment_status);
  }
});

test("only explicit cancellations and refunds are classified as reversed", () => {
  for (const status of ["cancelled", "canceled", "refunded"]) {
    assert.equal(classifyStoreEarningsLedgerStatus({ status, payment_status: "cod" }), "REVERSED", status);
  }
  assert.equal(classifyStoreEarningsLedgerStatus({ status: "delivered", payment_status: "refunded" }), "REVERSED");
});
