import test from "node:test";
import assert from "node:assert/strict";
import { aggregateCheckoutQuantities, buildStoreOrderTotals, calculateStoreDiscountPaise } from "../src/checkout-math.mjs";

test("aggregates duplicate cart lines and enforces the total per-product cap", () => {
  const result = aggregateCheckoutQuantities([
    { storeId: "store-a", itemId: "rice", qty: 2 },
    { storeId: "store-a", productId: "rice", quantity: 3 },
    { storeId: "store-b", itemId: "rice", qty: 1 }
  ]);
  assert.deepEqual([...result.entries()], [
    ["store-a::rice", 5],
    ["store-b::rice", 1]
  ]);
  assert.throws(() => aggregateCheckoutQuantities([
    { storeId: "store-a", itemId: "rice", qty: 50 },
    { storeId: "store-a", itemId: "rice", qty: 1 }
  ]), /Maximum 50 units/);
});

test("rejects fractional, non-positive and unsafe quantities instead of rounding them down", () => {
  for (const qty of [0, -1, 1.9, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => aggregateCheckoutQuantities([
      { storeId: "store-a", itemId: "rice", qty }
    ]), /Invalid cart item/);
  }
});

test("allocates a coupon across multiple Stores and reconciles exactly to one checkout total", () => {
  const rows = buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 200 },
    { storeId: "store-b", items: [], subtotal: 500 }
  ], {
    deliveryFee: 2500,
    handlingFee: 20,
    tip: 100,
    couponDiscount: 450,
    checkoutTotal: 2870
  });
  assert.deepEqual(rows.map(row => row.total), [2620, 250]);
  assert.deepEqual(rows.map(row => row.couponDiscount), [200, 250]);
  assert.equal(rows.reduce((sum, row) => sum + row.total, 0), 2870);
});

test("applies the ₹1 minimum once to the whole cart, not once per Store", () => {
  const rows = buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 30 },
    { storeId: "store-b", items: [], subtotal: 30 }
  ], {
    deliveryFee: 0,
    handlingFee: 0,
    tip: 0,
    couponDiscount: 0,
    checkoutTotal: 100
  });
  assert.deepEqual(rows.map(row => row.total), [70, 30]);
  assert.equal(rows.reduce((sum, row) => sum + row.total, 0), 100);
});

test("rejects a coupon larger than the subtotal and totals that cannot reconcile", () => {
  assert.throws(() => buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 50 }
  ], { deliveryFee: 0, handlingFee: 0, tip: 0, couponDiscount: 51, checkoutTotal: 100 }), /exceeds/);
  assert.throws(() => buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 80 },
    { storeId: "store-b", items: [], subtotal: 80 }
  ], { deliveryFee: 0, handlingFee: 0, tip: 0, couponDiscount: 0, checkoutTotal: 100 }), /exceed/);
});

test("applies each Store discount to that Store and keeps the group sum exact", () => {
  const rows = buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 10000, storeDiscount: 1000 },
    { storeId: "store-b", items: [], subtotal: 5000, storeDiscount: 500 }
  ], {
    deliveryFee: 2500,
    handlingFee: 0,
    tip: 0,
    couponDiscount: 1000,
    checkoutTotal: 15000
  });
  assert.deepEqual(rows.map(row => row.storeDiscount), [1000, 500]);
  assert.deepEqual(rows.map(row => row.couponDiscount), [1000, 0]);
  assert.deepEqual(rows.map(row => row.total), [10500, 4500]);
  assert.equal(rows.reduce((sum, row) => sum + row.total, 0), 15000);
});

test("rejects Store discounts larger than the Store's subtotal", () => {
  assert.throws(() => buildStoreOrderTotals([
    { storeId: "store-a", items: [], subtotal: 500, storeDiscount: 501 }
  ], { deliveryFee: 0, handlingFee: 0, tip: 0, couponDiscount: 0, checkoutTotal: 100 }), /Store discount is invalid/);
});

test("calculates Store-wide discounts as a true percentage of paise subtotal", () => {
  assert.equal(calculateStoreDiscountPaise(10000, 5, 0), 500); // ₹100 at 5% = ₹5
  assert.equal(calculateStoreDiscountPaise(10000, 10, 10000), 1000); // minimum met exactly
  assert.equal(calculateStoreDiscountPaise(9999, 10, 10000), 0); // minimum not met
  assert.equal(calculateStoreDiscountPaise(10000, 80, 0), 8000);
  assert.equal(calculateStoreDiscountPaise(0, 80, 0), 0);
  assert.throws(() => calculateStoreDiscountPaise(10000, 81, 0), /Invalid Store discount input/);
});


test("first-order fee offer waives both fees only for an eligible first order", async () => {
  const { resolveFirstOrderFeeOffer } = await import("../src/checkout-math.mjs");
  assert.deepEqual(resolveFirstOrderFeeOffer({ isFirstOrder: true }), {
    applies: true,
    waiveDelivery: true,
    waiveHandling: true
  });
});

test("first-order fee offer supports independent Admin switches", async () => {
  const { resolveFirstOrderFeeOffer } = await import("../src/checkout-math.mjs");
  assert.deepEqual(resolveFirstOrderFeeOffer({
    isFirstOrder: true,
    freeDeliveryEnabled: false,
    freeHandlingEnabled: true
  }), { applies: true, waiveDelivery: false, waiveHandling: true });
  assert.deepEqual(resolveFirstOrderFeeOffer({
    isFirstOrder: true,
    freeDeliveryEnabled: true,
    freeHandlingEnabled: false
  }), { applies: true, waiveDelivery: true, waiveHandling: false });
});

test("first-order fee offer is disabled for repeat orders or when the master switch is off", async () => {
  const { resolveFirstOrderFeeOffer } = await import("../src/checkout-math.mjs");
  assert.deepEqual(resolveFirstOrderFeeOffer({ isFirstOrder: false }), {
    applies: false,
    waiveDelivery: false,
    waiveHandling: false
  });
  assert.deepEqual(resolveFirstOrderFeeOffer({
    isFirstOrder: true,
    offerEnabled: false
  }), { applies: false, waiveDelivery: false, waiveHandling: false });
});
