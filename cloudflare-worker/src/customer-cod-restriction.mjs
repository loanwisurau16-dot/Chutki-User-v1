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
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 3;
  const spamScore = Number(customerProfile?.spamScore || 0);
  return settings?.blockCodForFlaggedUsers !== false &&
    Number.isFinite(spamScore) &&
    spamScore >= threshold;
}


/**
 * Use the stored Admin profile score when present, while ensuring the live,
 * verifiable customer-cancelled COD history is never silently ignored.
 * Only customer-initiated COD cancellations are included by the caller.
 */
export function resolveCustomerSpamScore(customerProfile, customerCancelledCodCount) {
  const stored = Number(customerProfile?.spamScore);
  const history = Number(customerCancelledCodCount);
  const storedScore = Number.isFinite(stored) && stored > 0 ? stored : 0;
  const historyScore = Number.isFinite(history) && history > 0 ? Math.floor(history) : 0;
  return Math.max(storedScore, historyScore);
}
