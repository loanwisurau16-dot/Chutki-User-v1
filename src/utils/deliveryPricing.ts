export interface DeliveryPricingZone {
  id: string;
  name?: string;
  areaCode?: string;
  pinCodes?: string[];
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  enabled?: boolean;
  deliveryCharge?: number;
  freeDeliveryAbove?: number;
  minOrderAmount?: number;
  etaText?: string;
  allowCod?: boolean;
  allowUpi?: boolean;
  priority?: string;
  pauseReason?: string;
}

export interface DeliveryPricingConfig {
  zones?: DeliveryPricingZone[];
  restrictOrdersToSelectedAreas?: boolean;
  outsideAreaMessage?: string;
  defaultFallbackCharge?: number;
}

export interface DeliveryPricingResult {
  available: boolean;
  code: string;
  message?: string;
  deliveryFeePaise?: number;
  baseDeliveryFeePaise?: number;
  freeDeliveryThresholdPaise?: number;
  minOrderAmount?: number;
  allowCod?: boolean;
  allowUpi?: boolean;
  etaText?: string;
  feeSource?: string;
  zoneId?: string;
  zoneName?: string;
  areaCode?: string;
  matchedBy?: string;
  isFreeDelivery?: boolean;
  needsLocation?: boolean;
}

const PRIORITY_RANK: Record<string, number> = { EXPRESS: 0, STANDARD: 1, EXTENDED: 2 };

function finiteNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (value: number) => value * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function normalizePin(value: unknown): string {
  const pin = String(value || '').replace(/\D/g, '');
  return /^\d{6}$/.test(pin) ? pin : '';
}

function extractPin(address: string): string {
  return address.match(/(?:^|\D)(\d{6})(?:\D|$)/)?.[1] || '';
}

export function resolveDeliveryPricing(params: {
  config?: DeliveryPricingConfig;
  lat?: number | null;
  lng?: number | null;
  address?: string;
  subtotalPaise?: number;
  globalDeliveryCharge?: number;
  globalFreeDeliveryAbove?: number;
  globalMinOrderAmount?: number;
  plusActive?: boolean;
  requireCoordinates?: boolean;
}): DeliveryPricingResult {
  const config = params.config || {};
  const subtotal = Math.max(0, Math.floor(finiteNumber(params.subtotalPaise, 0)));
  const latitude = params.lat == null || params.lat === '' ? NaN : Number(params.lat);
  const longitude = params.lng == null || params.lng === '' ? NaN : Number(params.lng);
  const validCoordinates = Number.isFinite(latitude) && Number.isFinite(longitude) &&
    latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;
  const pin = extractPin(String(params.address || ''));

  if (params.requireCoordinates && !validCoordinates) {
    return { available: false, code: 'DELIVERY_LOCATION_REQUIRED', message: 'Delivery map pin is required to calculate the service area and delivery fee.' };
  }

  const candidates: Array<{
    zone: DeliveryPricingZone;
    radiusKm: number;
    radiusMatched: boolean;
    normalizedDistance: number;
  }> = [];

  for (const zone of config.zones || []) {
    const radiusKm = finiteNumber(zone.radiusKm, 0);
    if (radiusKm <= 0 || radiusKm > 100) continue;
    const hasCenter = zone.centerLat != null && zone.centerLng != null &&
      Number.isFinite(Number(zone.centerLat)) && Number.isFinite(Number(zone.centerLng));
    const distance = validCoordinates && hasCenter
      ? haversineKm(latitude, longitude, Number(zone.centerLat), Number(zone.centerLng))
      : Number.POSITIVE_INFINITY;
    const radiusMatched = distance <= radiusKm;
    const pinMatched = Boolean(pin) && Array.isArray(zone.pinCodes) &&
      zone.pinCodes.some(value => normalizePin(value) === pin);
    if (!radiusMatched && !pinMatched) continue;
    candidates.push({
      zone,
      radiusKm,
      radiusMatched,
      normalizedDistance: radiusMatched ? distance / radiusKm : Number.POSITIVE_INFINITY,
    });
  }

  candidates.sort((a, b) => {
    if (a.radiusMatched !== b.radiusMatched) return a.radiusMatched ? -1 : 1;
    if (a.normalizedDistance !== b.normalizedDistance) return a.normalizedDistance - b.normalizedDistance;
    if (a.radiusKm !== b.radiusKm) return a.radiusKm - b.radiusKm;
    const ap = PRIORITY_RANK[String(a.zone.priority || 'STANDARD').toUpperCase()] ?? 9;
    const bp = PRIORITY_RANK[String(b.zone.priority || 'STANDARD').toUpperCase()] ?? 9;
    if (ap !== bp) return ap - bp;
    return String(a.zone.id).localeCompare(String(b.zone.id));
  });

  const selected = candidates[0];
  const zone = selected?.zone;
  if (zone && zone.enabled === false) {
    return {
      available: false,
      code: 'DELIVERY_SERVICE_AREA_PAUSED',
      message: zone.pauseReason
        ? `Delivery is paused in ${zone.name || 'this service area'}: ${zone.pauseReason}`
        : `Delivery is currently paused in ${zone.name || 'this service area'}.`,
      zoneId: zone.id,
      zoneName: zone.name || '',
    };
  }

  const needsLocation = !validCoordinates && !pin;
  if (!zone && config.restrictOrdersToSelectedAreas === true && !needsLocation) {
    return {
      available: false,
      code: 'DELIVERY_OUTSIDE_SERVICE_AREA',
      message: config.outsideAreaMessage || 'Delivery is not available in this location. Please select an active service area.',
    };
  }

  const globalFee = finiteNumber(params.globalDeliveryCharge, 25);
  const fallbackFee = config.defaultFallbackCharge == null
    ? globalFee
    : finiteNumber(config.defaultFallbackCharge, globalFee);
  const feeRupees = Math.max(0, zone
    ? finiteNumber(zone.deliveryCharge, globalFee)
    : fallbackFee);
  const freeAbove = Math.max(0, zone
    ? finiteNumber(zone.freeDeliveryAbove, finiteNumber(params.globalFreeDeliveryAbove, 299))
    : finiteNumber(params.globalFreeDeliveryAbove, 299));
  const minimumOrder = Math.max(
    0,
    finiteNumber(params.globalMinOrderAmount, 0),
    finiteNumber(zone?.minOrderAmount, 0),
  );
  const thresholdPaise = Math.round(freeAbove * 100);
  const isFree = params.plusActive === true || subtotal >= thresholdPaise;

  return {
    available: true,
    code: needsLocation ? 'DELIVERY_LOCATION_PENDING' : 'DELIVERY_PRICED',
    deliveryFeePaise: isFree ? 0 : Math.round(feeRupees * 100),
    baseDeliveryFeePaise: Math.round(feeRupees * 100),
    freeDeliveryThresholdPaise: thresholdPaise,
    minOrderAmount: minimumOrder,
    allowCod: zone?.allowCod !== false,
    allowUpi: zone?.allowUpi !== false,
    etaText: zone?.etaText || '',
    feeSource: zone ? 'SERVICE_AREA' : config.defaultFallbackCharge != null ? 'OUTSIDE_ZONE_FALLBACK' : 'CUSTOMIZER_GLOBAL',
    zoneId: zone?.id || '',
    zoneName: zone?.name || '',
    areaCode: zone?.areaCode || '',
    matchedBy: zone ? selected?.radiusMatched ? 'GEOFENCE' : 'PIN_CODE' : 'FALLBACK',
    isFreeDelivery: isFree,
    needsLocation,
  };
}
