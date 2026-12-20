// One authoritative delivery-pricing resolver shared by checkout and tests.
const PRIORITY_RANK = { EXPRESS: 0, STANDARD: 1, EXTENDED: 2 };

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = value => value * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function normalizePin(value) {
  const pin = String(value || "").replace(/\D/g, "");
  return /^\d{6}$/.test(pin) ? pin : "";
}

function extractPin(address) {
  const match = String(address || "").match(/(?:^|\D)(\d{6})(?:\D|$)/);
  return match ? match[1] : "";
}

function compareCandidates(a, b) {
  if (a.radiusMatched !== b.radiusMatched) return a.radiusMatched ? -1 : 1;
  if (a.normalizedDistance !== b.normalizedDistance) return a.normalizedDistance - b.normalizedDistance;
  if (a.radiusKm !== b.radiusKm) return a.radiusKm - b.radiusKm;
  const aPriority = PRIORITY_RANK[String(a.zone.priority || "STANDARD").toUpperCase()] ?? 9;
  const bPriority = PRIORITY_RANK[String(b.zone.priority || "STANDARD").toUpperCase()] ?? 9;
  if (aPriority !== bPriority) return aPriority - bPriority;
  return String(a.zone.id || "").localeCompare(String(b.zone.id || ""));
}

export function resolveDeliveryPricing({
  config = {},
  lat,
  lng,
  address = "",
  subtotalPaise = 0,
  globalDeliveryCharge = 25,
  globalFreeDeliveryAbove = 299,
  globalMinOrderAmount = 0,
  plusActive = false,
  requireCoordinates = false,
} = {}) {
  const subtotal = Math.max(0, Math.floor(finiteNumber(subtotalPaise, 0)));
  const hasLat = lat !== undefined && lat !== null && lat !== "";
  const hasLng = lng !== undefined && lng !== null && lng !== "";
  const latitude = hasLat ? Number(lat) : NaN;
  const longitude = hasLng ? Number(lng) : NaN;
  const validCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude) &&
    latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;

  if (requireCoordinates && !validCoordinates) {
    return { available: false, code: "DELIVERY_LOCATION_REQUIRED", message: "Delivery map pin is required to calculate the service area and delivery fee." };
  }

  const pin = extractPin(address);
  const zones = Array.isArray(config.zones) ? config.zones : [];
  const candidates = [];

  for (const zone of zones) {
    if (!zone || typeof zone !== "object") continue;
    const radiusKm = finiteNumber(zone.radiusKm, 0);
    if (radiusKm <= 0 || radiusKm > 100) continue;
    const hasCenter = Number.isFinite(Number(zone.centerLat)) && Number.isFinite(Number(zone.centerLng));
    const distance = validCoordinates && hasCenter
      ? distanceKm(latitude, longitude, Number(zone.centerLat), Number(zone.centerLng))
      : Infinity;
    const radiusMatched = distance <= radiusKm;
    const pinMatched = Boolean(pin) && Array.isArray(zone.pinCodes) &&
      zone.pinCodes.some(value => normalizePin(value) === pin);
    if (!radiusMatched && !pinMatched) continue;
    candidates.push({
      zone,
      radiusKm,
      radiusMatched,
      distanceKm: distance,
      normalizedDistance: radiusMatched ? distance / radiusKm : Infinity,
    });
  }
  candidates.sort(compareCandidates);
  const selected = candidates[0] || null;
  const zone = selected?.zone || null;

  if (zone && zone.enabled === false) {
    return {
      available: false,
      code: "DELIVERY_SERVICE_AREA_PAUSED",
      message: zone.pauseReason
        ? `Delivery is paused in ${zone.name || "this service area"}: ${zone.pauseReason}`
        : `Delivery is currently paused in ${zone.name || "this service area"}.`,
      zoneId: String(zone.id || ""),
      zoneName: String(zone.name || ""),
    };
  }

  if (!zone && config.restrictOrdersToSelectedAreas === true) {
    return {
      available: false,
      code: "DELIVERY_OUTSIDE_SERVICE_AREA",
      message: String(config.outsideAreaMessage || "Delivery is not available in this location. Please select an active service area."),
    };
  }

  const feeRupees = Math.max(0, finiteNumber(
    zone ? zone.deliveryCharge : config.defaultFallbackCharge,
    zone ? globalDeliveryCharge : globalDeliveryCharge
  ));
  const freeAboveRupees = Math.max(0, finiteNumber(
    zone ? zone.freeDeliveryAbove : globalFreeDeliveryAbove,
    globalFreeDeliveryAbove
  ));
  const minimumOrderAmount = Math.max(
    0,
    finiteNumber(globalMinOrderAmount, 0),
    finiteNumber(zone?.minOrderAmount, 0)
  );
  const freeThresholdPaise = Math.round(freeAboveRupees * 100);
  const isFreeDelivery = plusActive === true || subtotal >= freeThresholdPaise;
  const deliveryFeePaise = isFreeDelivery ? 0 : Math.round(feeRupees * 100);

  return {
    available: true,
    code: "DELIVERY_PRICED",
    deliveryFeePaise,
    baseDeliveryFeePaise: Math.round(feeRupees * 100),
    freeDeliveryThresholdPaise: freeThresholdPaise,
    minOrderAmount: minimumOrderAmount,
    allowCod: zone?.allowCod !== false,
    allowUpi: zone?.allowUpi !== false,
    etaText: String(zone?.etaText || ""),
    feeSource: zone ? "SERVICE_AREA" : config.defaultFallbackCharge != null ? "OUTSIDE_ZONE_FALLBACK" : "CUSTOMIZER_GLOBAL",
    zoneId: zone ? String(zone.id || "") : "",
    zoneName: zone ? String(zone.name || "") : "",
    areaCode: zone ? String(zone.areaCode || "") : "",
    matchedBy: zone ? (selected.radiusMatched ? "GEOFENCE" : "PIN_CODE") : "FALLBACK",
    isFreeDelivery,
  };
}
