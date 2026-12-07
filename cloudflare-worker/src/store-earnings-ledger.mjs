const REVERSED_ORDER_STATUSES = new Set(["cancelled", "canceled", "refunded"]);
const SETTLED_PAYMENT_STATUSES = new Set(["paid", "verified", "completed"]);

/**
 * Classify a Store order for the earnings ledger.
 *
 * Revenue is ACTIVE only after delivery and payment settlement.
 * Delivered-but-unsettled orders remain PENDING_PAYMENT.
 * Only explicit cancellation/refund states are REVERSED.
 * Placed/confirmed/preparing and other non-terminal orders are IN_PROGRESS.
 */
export function classifyStoreEarningsLedgerStatus(order) {
  const status = String(order?.status || "").trim().toLowerCase();
  const paymentStatus = String(order?.payment_status ?? order?.paymentStatus ?? "")
    .trim()
    .toLowerCase();

  if (REVERSED_ORDER_STATUSES.has(status) || paymentStatus === "refunded") {
    return "REVERSED";
  }
  if (status === "delivered") {
    return SETTLED_PAYMENT_STATUSES.has(paymentStatus) ? "ACTIVE" : "PENDING_PAYMENT";
  }
  return "IN_PROGRESS";
}


/**
 * Return a non-withdrawable breakdown for delivered orders whose payment has
 * not settled. COD becomes payable only after verified Rider cash handover.
 * Monetary values are integer paise.
 */
export function calculatePendingStorePayment(order, commissionPercent) {
  const status = String(order?.status || "").trim().toLowerCase();
  const paymentStatus = String(order?.payment_status ?? order?.paymentStatus ?? "")
    .trim()
    .toLowerCase();
  const paymentMethod = String(order?.payment_method ?? order?.paymentMethod ?? "")
    .trim()
    .toUpperCase();
  const reversed = REVERSED_ORDER_STATUSES.has(status) || paymentStatus === "refunded";
  const settled = SETTLED_PAYMENT_STATUSES.has(paymentStatus);

  if (status !== "delivered" || reversed || settled) {
    return {
      pendingGrossAmount: 0,
      pendingCommissionAmount: 0,
      pendingStoreEarning: 0,
      pendingPaymentReason: ""
    };
  }

  const isCod = paymentStatus === "cod" ||
    ["COD", "CASH", "CASH_ON_DELIVERY"].includes(paymentMethod);
  const gross = Math.max(
    0,
    Number(order?.subtotal_paise ?? order?.subtotalPaise ?? 0) -
      Number(order?.discount_paise ?? order?.discountPaise ?? 0)
  );
  const rawRate = Number(commissionPercent);
  const rate = Number.isFinite(rawRate) ? Math.max(0, Math.min(100, rawRate)) : 0;
  const commission = Math.min(gross, Math.round(gross * rate / 100));

  return {
    pendingGrossAmount: gross,
    pendingCommissionAmount: commission,
    pendingStoreEarning: Math.max(0, gross - commission),
    pendingPaymentReason: isCod
      ? "COD_REMITTANCE_PENDING"
      : "PAYMENT_VERIFICATION_PENDING"
  };
}
