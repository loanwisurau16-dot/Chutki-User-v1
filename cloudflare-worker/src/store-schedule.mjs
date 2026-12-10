export const STORE_ICON_PRESETS = Object.freeze([
  "preset:grocery",
  "preset:vegetables",
  "preset:fruits",
  "preset:general"
]);

export function isStoreIconPreset(value) {
  return STORE_ICON_PRESETS.includes(String(value || "").trim().toLowerCase());
}

function to24HourMinutes(hourText, minuteText, meridiem) {
  let hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || hour < 1 || hour > 12 ||
      !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const suffix = String(meridiem || "").toUpperCase();
  if (suffix === "PM" && hour !== 12) hour += 12;
  if (suffix === "AM" && hour === 12) hour = 0;
  return hour * 60 + minute;
}

/**
 * Canonical Store hours are stored as "HH:mm-HH:mm" in India Standard Time.
 * Legacy "7:00 AM - 9:00 PM" strings remain readable during migration.
 * Equal opening and closing times are rejected; 24-hour stores should use
 * distinct times or a future explicit 24-hour schedule option.
 */
export function parseStoreOperatingHours(value) {
  const text = String(value || "").trim();
  const match24 = text.match(/^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/);
  let openMinute;
  let closeMinute;
  if (match24) {
    openMinute = Number(match24[1]) * 60 + Number(match24[2]);
    closeMinute = Number(match24[3]) * 60 + Number(match24[4]);
  } else {
    const match12 = text.match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)\s*-\s*(\d{1,2}):([0-5]\d)\s*(AM|PM)$/i);
    if (!match12) return null;
    openMinute = to24HourMinutes(match12[1], match12[2], match12[3]);
    closeMinute = to24HourMinutes(match12[4], match12[5], match12[6]);
  }
  if (openMinute == null || closeMinute == null || openMinute === closeMinute) return null;
  return { openMinute, closeMinute };
}

export function getIndiaLocalMinute(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(nowMs));
  const hour = Number(parts.find(part => part.type === "hour")?.value);
  const minute = Number(parts.find(part => part.type === "minute")?.value);
  return hour * 60 + minute;
}

/**
 * Returns true/false when a schedule is configured, or null for legacy/free-text
 * hours that cannot be interpreted. The close boundary is exclusive.
 * Overnight schedules such as 18:00-02:00 are supported.
 */
export function isStoreOpenBySchedule(hours, nowMs = Date.now()) {
  const schedule = parseStoreOperatingHours(hours);
  if (!schedule) return null;
  const currentMinute = getIndiaLocalMinute(nowMs);
  if (schedule.openMinute < schedule.closeMinute) {
    return currentMinute >= schedule.openMinute && currentMinute < schedule.closeMinute;
  }
  return currentMinute >= schedule.openMinute || currentMinute < schedule.closeMinute;
}

/**
 * Manual Store Open/Close is a temporary override that expires at the next
 * scheduled boundary. That preserves the quick-close control without defeating
 * the automatic daily schedule.
 */
export function getStoreStatusOverrideExpiry(hours, requestedOpen, nowMs = Date.now()) {
  const schedule = parseStoreOperatingHours(hours);
  if (!schedule) return null;
  const targetMinute = requestedOpen ? schedule.closeMinute : schedule.openMinute;
  const currentMinute = getIndiaLocalMinute(nowMs);
  let minutesUntilBoundary = (targetMinute - currentMinute + 1440) % 1440;
  if (minutesUntilBoundary === 0) minutesUntilBoundary = 1440;
  return new Date(nowMs + minutesUntilBoundary * 60_000).toISOString();
}

export function getEffectiveStoreOpen(store, profileSettings = {}, nowMs = Date.now()) {
  const suspended = store?.suspended === true || Number(store?.suspended || 0) === 1;
  if (suspended) return false;
  const status = String(store?.status || "").trim().toLowerCase();
  const approved = store?.approved === true || Number(store?.approved || 0) === 1;
  if (status && !["active", "approved"].includes(status)) return false;
  if (store && Object.prototype.hasOwnProperty.call(store, "approved") && !approved) return false;

  const scheduledState = isStoreOpenBySchedule(store?.hours, nowMs);
  if (scheduledState == null) {
    return store?.is_open === true || Number(store?.is_open || 0) === 1;
  }

  const override = String(profileSettings?.manualStoreStatusOverride || "").toUpperCase();
  const overrideUntil = Date.parse(String(profileSettings?.manualStoreStatusOverrideUntil || ""));
  if ((override === "OPEN" || override === "CLOSED") &&
      Number.isFinite(overrideUntil) && overrideUntil > nowMs) {
    return override === "OPEN";
  }
  return scheduledState;
}
