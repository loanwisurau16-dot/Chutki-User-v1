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
