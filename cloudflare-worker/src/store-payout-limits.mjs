/**
 * Resolve Store payout limits from the Admin-owned settings document.
 * Values are rupees in Admin settings and paise in the payout API.
 */
export function resolveStorePayoutLimits(settings = {}) {
  const minimumRupees = Number(settings.minStorePayout ?? 10);
  const maximumRupees = Number(settings.maxStorePayout ?? 50000);

  if (!Number.isFinite(minimumRupees) || !Number.isFinite(maximumRupees) ||
      minimumRupees < 0 || maximumRupees <= 0 || minimumRupees > maximumRupees) {
    throw new Error("Admin Store payout limits are invalid");
  }

  const minPayoutPaise = Math.round(minimumRupees * 100);
  const maxPayoutPaise = Math.round(maximumRupees * 100);
  if (!Number.isSafeInteger(minPayoutPaise) || !Number.isSafeInteger(maxPayoutPaise) ||
      maxPayoutPaise <= 0 || minPayoutPaise > maxPayoutPaise) {
    throw new Error("Admin Store payout limits exceed safe monetary bounds");
  }

  return { minPayoutPaise, maxPayoutPaise };
}
