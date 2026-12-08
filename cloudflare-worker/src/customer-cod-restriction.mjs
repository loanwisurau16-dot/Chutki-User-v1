const AUTO_COD_RESTRICTION_DAYS = 7;
const AUTO_COD_RESTRICTION_MS = AUTO_COD_RESTRICTION_DAYS * 24 * 60 * 60 * 1000;

function expiryTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Start an automatic seven-day COD restriction when the Admin risk threshold
 * is first reached or the risk score rises after an earlier window expires.
 * A stored risk snapshot prevents old history from renewing the restriction
 * forever. Manual RESTRICT and ALLOW always take precedence.
 */
export function ensureAutomaticCustomerCodRestriction(codRestriction, customerProfile, customerCancelledCodCount, settings, now = Date.now()) {
  const current = codRestriction && typeof codRestriction === "object" ? codRestriction : {};
  const mode = String(current.mode || "AUTO").trim().toUpperCase();
  if (mode === "ALLOW") return null;
  if (mode === "RESTRICT") {
    const manualExpiry = expiryTimestamp(current.expiresAt);
    if (manualExpiry === null || !Number.isFinite(manualExpiry) || manualExpiry > now) return null;
  }
  if (settings?.blockCodForFlaggedUsers === false) return null;
  const rawThreshold = Number(settings?.spamAutoBlockThreshold ?? 3);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 3;
  const riskScore = resolveCustomerSpamScore(customerProfile, customerCancelledCodCount);
  if (riskScore < threshold) return null;
  const currentAutoExpiry = expiryTimestamp(current.autoExpiresAt);
  const automaticWindowActive = Number.isFinite(currentAutoExpiry) && currentAutoExpiry > now;
  const previousRiskScore = Number(current.autoRiskScore);
  const previousProfileScore = Number(current.autoProfileScore);
  const previousCancellationCount = Number(current.autoCancellationCount);
  const previousThreshold = Number(current.autoThreshold);
  const hasPreviousSnapshot =
    current.autoRiskScore !== null && current.autoRiskScore !== undefined &&
    current.autoProfileScore !== null && current.autoProfileScore !== undefined &&
    current.autoCancellationCount !== null && current.autoCancellationCount !== undefined &&
    current.autoThreshold !== null && current.autoThreshold !== undefined &&
    Number.isFinite(previousRiskScore) &&
    Number.isFinite(previousProfileScore) &&
    Number.isFinite(previousCancellationCount) &&
    Number.isFinite(previousThreshold);
  const profileScore = Math.max(0, Number(customerProfile?.spamScore) || 0);
  const cancellationCount = Number.isFinite(Number(customerCancelledCodCount))
    ? Math.max(0, Math.floor(Number(customerCancelledCodCount)))
    : 0;
  const newRiskEvent = hasPreviousSnapshot && (
    profileScore > previousProfileScore ||
    cancellationCount > previousCancellationCount
  );
  if (hasPreviousSnapshot && !newRiskEvent && threshold === previousThreshold) return null;
  if (hasPreviousSnapshot && threshold !== previousThreshold && !newRiskEvent && riskScore < threshold) return null;

  // A new risk event during an active window is recorded but must not extend
  // the current seven-day expiry. It cannot trigger a second window immediately
  // after expiry unless a still newer risk event occurs after that expiry.
  if (automaticWindowActive) {
    return {
      ...current,
      autoRiskScore: riskScore,
      autoProfileScore: profileScore,
      autoCancellationCount: cancellationCount,
      autoThreshold: threshold,
      autoLastObservedAt: now
    };
  }

  return {
    ...current,
    mode: "AUTO",
    reason: "",
    note: "",
    expiresAt: null,
    autoExpiresAt: new Date(now + AUTO_COD_RESTRICTION_MS).toISOString(),
    autoRestrictedAt: now,
    autoRiskScore: riskScore,
    autoProfileScore: profileScore,
    autoCancellationCount: cancellationCount,
    autoThreshold: threshold,
    autoReason: `Risk score ${riskScore} reached the Admin threshold (${threshold}); automatic COD restriction lasts ${AUTO_COD_RESTRICTION_DAYS} days`
  };
}

/**
 * Manual restrictions are independent of the global automatic-rule switch.
 * Automatic risk blocks are effective only while their stored seven-day
 * expiry is active; ALLOW overrides both modes.
 */
export function isCustomerCodRestricted(codRestriction, customerProfile, settings, now = Date.now(), customerCancelledCodCount = 0) {
  const mode = String(codRestriction?.mode || "AUTO").trim().toUpperCase();
  if (mode === "ALLOW") return false;
  if (mode === "RESTRICT") {
    const manualExpiry = expiryTimestamp(codRestriction?.expiresAt);
    if (manualExpiry === null || !Number.isFinite(manualExpiry) || manualExpiry > now) return true;
  }
  if (settings?.blockCodForFlaggedUsers === false) return false;
  const rawThreshold = Number(settings?.spamAutoBlockThreshold ?? 3);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 3;
  const riskScore = resolveCustomerSpamScore(customerProfile, customerCancelledCodCount);
  const automaticExpiry = expiryTimestamp(codRestriction?.autoExpiresAt);
  return Number.isFinite(automaticExpiry) && automaticExpiry > now && riskScore >= threshold;
}

/** Combine the Admin-maintained profile score and live customer COD history. */
export function resolveCustomerSpamScore(customerProfile, customerCancelledCodCount) {
  const stored = Number(customerProfile?.spamScore);
  const history = Number(customerCancelledCodCount);
  const storedScore = Number.isFinite(stored) && stored > 0 ? stored : 0;
  const historyScore = Number.isFinite(history) && history > 0 ? Math.floor(history) : 0;
  return Math.max(storedScore, historyScore);
}
