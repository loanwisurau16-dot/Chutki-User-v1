// Pure, deterministic checkout accounting helpers shared by the Worker and Node tests.
export function aggregateCheckoutQuantities(items, maxUnitsPerProduct = 50) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new Error("Cart is empty or too large");
  }
  if (!Number.isSafeInteger(maxUnitsPerProduct) || maxUnitsPerProduct < 1) {
    throw new Error("Invalid product quantity limit");
  }

  const quantities = new Map();
  for (const item of items) {
    const productId = String(item?.itemId || item?.productId || "");
    const storeId = String(item?.storeId || "");
    const rawQuantity = Number(item?.qty ?? item?.quantity ?? 0);
    if (!productId || !storeId || !Number.isSafeInteger(rawQuantity) ||
        rawQuantity < 1 || rawQuantity > maxUnitsPerProduct) {
      throw new Error("Invalid cart item");
    }

    const key = storeId + "::" + productId;
    const combined = (quantities.get(key) || 0) + rawQuantity;
    if (combined > maxUnitsPerProduct) {
      throw new Error("Maximum " + maxUnitsPerProduct + " units per product are allowed");
    }
    quantities.set(key, combined);
  }
  return quantities;
}

export function buildStoreOrderTotals(groups, {
  deliveryFee,
  handlingFee,
  tip,
  couponDiscount,
  checkoutTotal
}) {
  for (const [name, value] of Object.entries({ deliveryFee, handlingFee, tip, couponDiscount, checkoutTotal })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid checkout amount: " + name);
    }
  }
  if (checkoutTotal < 100) throw new Error("Checkout total must be at least 100 paise");

  const input = Array.from(groups || []);
  if (!input.length) throw new Error("At least one Store order is required");
  const subtotal = input.reduce((sum, group) => {
    if (!Number.isSafeInteger(group?.subtotal) || group.subtotal < 0) {
      throw new Error("Invalid Store subtotal");
    }
    return sum + group.subtotal;
  }, 0);
  if (couponDiscount > subtotal) throw new Error("Coupon discount exceeds the cart subtotal");

  let remainingCoupon = couponDiscount;
  const rows = input.map((group, index) => {
    const storeDiscount = Number(group.storeDiscount || 0);
    if (!Number.isSafeInteger(storeDiscount) || storeDiscount < 0 || storeDiscount > group.subtotal) {
      throw new Error("Store discount is invalid");
    }
    const discount = Math.min(remainingCoupon, Math.max(0, group.subtotal - storeDiscount));
    remainingCoupon -= discount;
    const fee = index === 0 ? deliveryFee : 0;
    const handling = index === 0 ? handlingFee : 0;
    const riderTip = index === 0 ? tip : 0;
    const total = group.subtotal + fee + handling + riderTip - discount - storeDiscount;
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error("Store order total is invalid");
    }
    return {
      storeId: group.storeId,
      items: group.items,
      subtotal: group.subtotal,
      delivery: fee,
      handling,
      tip: riderTip,
      couponDiscount: discount,
      storeDiscount,
      total
    };
  });

  if (remainingCoupon !== 0) throw new Error("Coupon discount could not be allocated");
  const allocated = rows.reduce((sum, row) => sum + row.total, 0);
  const adjustment = checkoutTotal - allocated;
  if (adjustment < 0) {
    throw new Error("Store order totals exceed the verified checkout total");
  }
  // The ₹1 minimum applies to the whole cart once, not once per Store.
  rows[0].total += adjustment;
  if (rows.reduce((sum, row) => sum + row.total, 0) !== checkoutTotal) {
    throw new Error("Store order totals do not reconcile to the checkout amount");
  }
  return rows;
}

export function calculateStoreDiscountPaise(subtotalPaise, percent, minimumOrderPaise) {
  if (!Number.isSafeInteger(subtotalPaise) || subtotalPaise < 0 ||
      !Number.isFinite(percent) || percent < 0 || percent > 80 ||
      !Number.isSafeInteger(minimumOrderPaise) || minimumOrderPaise < 0) {
    throw new Error("Invalid Store discount input");
  }
  if (percent <= 0 || subtotalPaise < minimumOrderPaise) return 0;
  return Math.min(subtotalPaise, Math.round(subtotalPaise * percent / 100));
}


export function resolveFirstOrderFeeOffer({
  isFirstOrder,
  offerEnabled = true,
  freeDeliveryEnabled = true,
  freeHandlingEnabled = true
} = {}) {
  const offerIsEnabled = isFirstOrder === true && offerEnabled !== false;
  const waiveDelivery = offerIsEnabled && freeDeliveryEnabled !== false;
  const waiveHandling = offerIsEnabled && freeHandlingEnabled !== false;
  return {
    applies: waiveDelivery || waiveHandling,
    waiveDelivery,
    waiveHandling
  };
}
