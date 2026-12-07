import test from "node:test";
import assert from "node:assert/strict";
import { calculatePendingStorePayment, classifyStoreEarningsLedgerStatus } from "../src/store-earnings-ledger.mjs";
import { readFileSync } from "node:fs";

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


test("delivered COD sales show expected Store share but remain pending until Rider remittance", () => {
  const order = {
    status: "delivered",
    payment_status: "cod",
    payment_method: "COD",
    subtotal_paise: 94900,
    discount_paise: 0
  };
  assert.equal(classifyStoreEarningsLedgerStatus(order), "PENDING_PAYMENT");
  assert.deepEqual(calculatePendingStorePayment(order, 5), {
    pendingGrossAmount: 94900,
    pendingCommissionAmount: 4745,
    pendingStoreEarning: 90155,
    pendingPaymentReason: "COD_REMITTANCE_PENDING"
  });
});

test("pending UPI verification is not mislabeled as COD remittance", () => {
  assert.deepEqual(calculatePendingStorePayment({
    status: "delivered",
    payment_status: "pending_verification",
    payment_method: "UPI",
    subtotal_paise: 10000,
    discount_paise: 500
  }, 5), {
    pendingGrossAmount: 9500,
    pendingCommissionAmount: 475,
    pendingStoreEarning: 9025,
    pendingPaymentReason: "PAYMENT_VERIFICATION_PENDING"
  });
});

test("settled, refunded and cancelled orders do not create pending Store earnings", () => {
  for (const order of [
    { status: "delivered", payment_status: "paid", payment_method: "COD", subtotal_paise: 10000 },
    { status: "delivered", payment_status: "refunded", payment_method: "COD", subtotal_paise: 10000 },
    { status: "cancelled", payment_status: "cod", payment_method: "COD", subtotal_paise: 10000 }
  ]) {
    assert.deepEqual(calculatePendingStorePayment(order, 5), {
      pendingGrossAmount: 0,
      pendingCommissionAmount: 0,
      pendingStoreEarning: 0,
      pendingPaymentReason: ""
    });
  }
});


test("Store earnings aggregate results map pending COD and payout totals to their own Promise slots", () => {
  const workerSource = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(
    workerSource.includes("const [ordersResult, payoutsResult, lifetimeTotalsResult, pendingCodTotalsResult, payoutTotalsResult] = await Promise.all(["),
    "pending COD aggregate must occupy Promise result slot 4"
  );
  const pendingCodQuery = workerSource.indexOf("AS pending_cod_order_count");
  const payoutTotalsQuery = workerSource.indexOf("AS payout_reserved_paise");
  assert.notEqual(pendingCodQuery, -1, "pending COD aggregate query must exist");
  assert.notEqual(payoutTotalsQuery, -1, "payout aggregate query must exist");
  assert.ok(
    pendingCodQuery < payoutTotalsQuery,
    "Promise result destructuring must keep pending COD in slot 4 and payout totals in slot 5"
  );
});
