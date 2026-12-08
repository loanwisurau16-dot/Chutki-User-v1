function expiryTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Resolve a customer's effective COD eligibility.
 * Per-customer Admin modes override the global spam-score rule:
 * - RESTRICT: force COD off until the expiry (or permanently when no expiry).
 * - ALLOW: let this customer use COD even when the automated spam rule flags them.
 * - AUTO/missing: follow the Admin-configured spam-score rule.
 *
 * This never overrides the global allowCod switch or the per-order COD amount cap.
 */
export function isCustomerCodRestricted(codRestriction, customerProfile, settings, now = Date.now()) {
  const mode = String(codRestriction?.mode || "AUTO").trim().toUpperCase();

  if (mode === "ALLOW") return false;

  if (mode === "RESTRICT") {
    const expiry = expiryTimestamp(codRestriction?.expiresAt);
    if (expiry === null || !Number.isFinite(expiry) || expiry > now) return true;
    // A timed manual restriction has expired; the automated rule takes over again.
  }

  const rawThreshold = Number(settings?.spamAutoBlockThreshold ?? 3);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1 ? Math.floor(rawThreshold) : 3;
  const spamScore = Number(customerProfile?.spamScore || 0);
  return settings?.blockCodForFlaggedUsers !== false &&
    Number.isFinite(spamScore) &&
    spamScore >= threshold;
}


export const AUTO_COD_RESTRICTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Calculate automatic COD risk using customer-cancelled COD events in a
 * rolling seven-day window. The automatic restriction expires when enough
 * qualifying cancellations age out of the window; a new cancellation can
 * extend the lock only while the configured threshold remains met.
 *
 * cancelledAtValues must be epoch milliseconds (the Worker selects updated_at,
 * which records when a cancellation happened, not when the order was placed).
 */
export function resolveCustomerCodRiskSnapshot(cancelledAtValues, thresholdValue = 3, now = Date.now()) {
  const rawThreshold = Number(thresholdValue ?? 3);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1
    ? Math.floor(rawThreshold)
    : 3;
  const windowStart = now - AUTO_COD_RESTRICTION_WINDOW_MS;
  const recent = (Array.isArray(cancelledAtValues) ? cancelledAtValues : [])
    .map((value) => Number(value))
    .filter((timestamp) =>
      Number.isFinite(timestamp) &&
      timestamp > windowStart &&
      timestamp <= now
    )
    .sort((a, b) => b - a);

  const customerCancelledCodOrders = recent.length;
  const automaticRestrictionUntil = customerCancelledCodOrders >= threshold
    ? recent[threshold - 1] + AUTO_COD_RESTRICTION_WINDOW_MS
    : null;

  return {
    threshold,
    windowDays: 7,
    customerCancelledCodOrders,
    spamScore: customerCancelledCodOrders,
    automaticRestricted: automaticRestrictionUntil !== null && automaticRestrictionUntil > now,
    automaticRestrictionUntil,
  };
}
