const toNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const normalizePin = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 6 ? digits : "";
};

export function distanceKilometers(lat1, lng1, lat2, lng2) {
  const toRadians = (degrees) => degrees * Math.PI / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
    Math.sin(dLng / 2) ** 2;
  const safeA = Math.min(1, Math.max(0, a));
  return 6371 * 2 * Math.atan2(Math.sqrt(safeA), Math.sqrt(1 - safeA));
}

/**
 * Resolve Admin service-area documents for one checkout.
 * Missing policy keeps the existing global delivery-fee behavior.
 */
export function resolveServiceAreaPolicy({
  config = {},
  zones = [],
  latitude,
  longitude,
  pinCode = "",
  subtotalPaise = 0,
  paymentMode = "",
  plusActive = false,
  settings = {},
} = {}) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  const validCoords =
    Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    Number.isFinite(lng) && lng >= -180 && lng <= 180 &&
    !(lat === 0 && lng === 0);
  const pin = normalizePin(pinCode);
  const normalizedZones = (Array.isArray(zones) ? zones : [])
    .filter((zone) => zone && typeof zone === "object")
    .map((zone) => {
      const centerLat = Number(zone.centerLat);
      const centerLng = Number(zone.centerLng);
      const radiusKm = Number(zone.radiusKm);
      const validZone =
        Number.isFinite(centerLat) && centerLat >= -90 && centerLat <= 90 &&
        Number.isFinite(centerLng) && centerLng >= -180 && centerLng <= 180 &&
        Number.isFinite(radiusKm) && radiusKm >= 0.2 && radiusKm <= 50;
      if (!validZone) return null;
      const pinCodes = Array.isArray(zone.pinCodes)
        ? zone.pinCodes.map(normalizePin).filter((value) => value.length === 6)
        : [];
      const distanceKm = validCoords
        ? distanceKilometers(lat, lng, centerLat, centerLng)
        : Number.POSITIVE_INFINITY;
      const pinMatched = !!pin && pinCodes.includes(pin);
      const radiusMatched = validCoords && distanceKm <= radiusKm;
      return {
        zone,
        distanceKm,
        matched: pinMatched || radiusMatched,
        enabled: zone.enabled !== false,
      };
    })
    .filter(Boolean)
    .filter((match) => match.matched)
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.distanceKm - b.distanceKm;
    });

  const activeMatch = normalizedZones.find((match) => match.enabled);
  const pausedMatch = normalizedZones.find((match) => !match.enabled);
  let selectedZone = activeMatch?.zone || null;
  const restrict = config?.restrictOrdersToSelectedAreas === true;

  if (!selectedZone && pausedMatch) {
    return {
      allowed: false,
      status: 403,
      code: "SERVICE_AREA_PAUSED",
      message: String(
        pausedMatch.zone.pauseReason ||
        "Delivery service is temporarily paused in this area. Please choose another location."
      ).slice(0, 240),
    };
  }

  if (!selectedZone && restrict) {
    const anyActiveZones = (Array.isArray(zones) ? zones : []).some(
      (zone) => zone && zone.enabled !== false
    );
    return {
      allowed: false,
      status: 403,
      code: "OUTSIDE_SERVICE_AREA",
      message: anyActiveZones
        ? String(config.outsideAreaMessage || "Delivery is not available at this location. Please choose a serviceable area.").slice(0, 240)
        : "Delivery is temporarily unavailable because no active service areas are configured. Please contact support.",
    };
  }

  const mode = String(paymentMode || "").toUpperCase();
  const allowCod = selectedZone ? selectedZone.allowCod !== false : true;
  const allowUpi = selectedZone ? selectedZone.allowUpi !== false : true;
  if (selectedZone && mode === "COD" && !allowCod) {
    return {
      allowed: false,
      status: 403,
      code: "SERVICE_AREA_COD_DISABLED",
      message: "Cash on Delivery is disabled in this service area. Choose UPI or Wallet.",
    };
  }
  if (selectedZone && mode === "UPI" && !allowUpi) {
    return {
      allowed: false,
      status: 403,
      code: "SERVICE_AREA_UPI_DISABLED",
      message: "UPI payment is disabled in this service area. Choose another payment method.",
    };
  }

  const globalMinOrderPaise = Math.round(Math.max(0, toNumber(settings.minOrderAmount, 0)) * 100);
  const zoneMinOrderPaise = selectedZone
    ? Math.round(Math.max(0, toNumber(selectedZone.minOrderAmount, 0)) * 100)
    : 0;
  const minOrderPaise = Math.max(globalMinOrderPaise, zoneMinOrderPaise);
  const subtotal = Math.max(0, toNumber(subtotalPaise, 0));

  let deliveryFeeRupees;
  let freeDeliveryAbove;
  if (selectedZone) {
    deliveryFeeRupees = Math.max(0, toNumber(selectedZone.deliveryCharge, toNumber(settings.deliveryCharge, 25)));
    freeDeliveryAbove = Math.max(0, toNumber(selectedZone.freeDeliveryAbove, toNumber(settings.freeDeliveryAbove, 299)));
  } else {
    const hasExplicitAreaPolicy = config && Object.keys(config).length > 0;
    deliveryFeeRupees = Math.max(
      0,
      toNumber(
        config.defaultFallbackCharge,
        hasExplicitAreaPolicy ? 35 : toNumber(settings.deliveryCharge, 25)
      )
    );
    freeDeliveryAbove = Math.max(0, toNumber(settings.freeDeliveryAbove, 299));
  }

  const freeThresholdPaise = Math.round(freeDeliveryAbove * 100);
  const deliveryFeePaise =
    plusActive || subtotal >= freeThresholdPaise
      ? 0
      : Math.round(deliveryFeeRupees * 100);

  return {
    allowed: true,
    code: selectedZone ? "SERVICE_AREA_MATCHED" : "SERVICE_AREA_FALLBACK",
    zoneId: selectedZone?.id || null,
    zoneName: selectedZone?.name || null,
    etaText: selectedZone?.etaText || null,
    deliveryFeePaise,
    minOrderPaise,
    allowCod,
    allowUpi,
    usedFallback: !selectedZone,
  };
}
