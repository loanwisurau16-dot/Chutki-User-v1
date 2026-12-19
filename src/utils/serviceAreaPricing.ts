export interface ServiceAreaPricingConfig {
  restrictOrdersToSelectedAreas?: boolean;
  defaultFallbackCharge?: number;
  outsideAreaMessage?: string;
}

export interface ServiceAreaPricingZone {
  id?: string;
  name?: string;
  areaCode?: string;
  pinCodes?: string[];
  centerLat?: number;
  centerLng?: number;
  radiusKm?: number;
  enabled?: boolean;
  deliveryCharge?: number;
  freeDeliveryAbove?: number;
  minOrderAmount?: number;
  allowCod?: boolean;
  allowUpi?: boolean;
  pauseReason?: string;
  etaText?: string;
}

export interface ServiceAreaDeliveryPricing {
  allowed: boolean;
  code: string;
  message: string;
  zoneId: string | null;
  zoneName: string | null;
  baseDeliveryCharge: number;
  deliveryCharge: number;
  freeDeliveryAbove: number;
  minOrderAmount: number;
  allowCod: boolean;
  allowUpi: boolean;
  usedFallback: boolean;
}

const numberOr = (value: unknown, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizePin = (value: unknown): string => {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length === 6 ? digits : '';
};

const addressPin = (address: string): string => {
  const match = String(address || '').match(/(?:^|\D)(\d{6})(?:\D|$)/);
  return normalizePin(match?.[1] || '');
};

const distanceKm = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  const safeA = Math.min(1, Math.max(0, a));
  return 6371 * 2 * Math.atan2(Math.sqrt(safeA), Math.sqrt(1 - safeA));
};

/**
 * Mirrors the Worker service-area fee selection for checkout display and the
 * expected-total guard. The Worker remains authoritative when placing orders.
 */
export function resolveCustomerDeliveryPricing(input: {
  config?: ServiceAreaPricingConfig;
  zones?: Record<string, ServiceAreaPricingZone> | ServiceAreaPricingZone[];
  latitude?: number | null;
  longitude?: number | null;
  address?: string;
  subtotal: number;
  globalDeliveryCharge: number;
  globalFreeDeliveryAbove: number;
  globalMinOrderAmount?: number;
  plusActive?: boolean;
}): ServiceAreaDeliveryPricing {
  const config = input.config || {};
  const zoneValues = Array.isArray(input.zones)
    ? input.zones
    : Object.entries(input.zones || {}).map(([id, zone]) => ({ ...zone, id: zone.id || id }));
  const lat = Number(input.latitude);
  const lng = Number(input.longitude);
  const validCoords = Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    Number.isFinite(lng) && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0);
  const pin = addressPin(input.address || '');
  const matches = zoneValues
    .filter((zone) => zone && typeof zone === 'object')
    .map((zone) => {
      const centerLat = Number(zone.centerLat);
      const centerLng = Number(zone.centerLng);
      const radiusKm = Number(zone.radiusKm);
      const validZone = Number.isFinite(centerLat) && centerLat >= -90 && centerLat <= 90 &&
        Number.isFinite(centerLng) && centerLng >= -180 && centerLng <= 180 &&
        Number.isFinite(radiusKm) && radiusKm >= 0.2 && radiusKm <= 50;
      if (!validZone) return null;
      const zonePins = Array.isArray(zone.pinCodes)
        ? zone.pinCodes.map(normalizePin).filter(Boolean)
        : [];
      const distance = validCoords ? distanceKm(lat, lng, centerLat, centerLng) : Number.POSITIVE_INFINITY;
      const pinMatched = Boolean(pin) && zonePins.includes(pin);
      const radiusMatched = validCoords && distance <= radiusKm;
      return {
        zone,
        distance,
        matched: pinMatched || radiusMatched,
        enabled: zone.enabled !== false,
      };
    })
    .filter((match): match is NonNullable<typeof match> => Boolean(match?.matched))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.distance - b.distance;
    });

  const activeMatch = matches.find((match) => match.enabled);
  const pausedMatch = matches.find((match) => !match.enabled);
  const selectedZone = activeMatch?.zone || null;
  const baseResult = {
    zoneId: selectedZone?.id || null,
    zoneName: selectedZone?.name || null,
    allowCod: selectedZone ? selectedZone.allowCod !== false : true,
    allowUpi: selectedZone ? selectedZone.allowUpi !== false : true,
    usedFallback: !selectedZone,
  };

  if (!selectedZone && pausedMatch) {
    return {
      allowed: false,
      code: 'SERVICE_AREA_PAUSED',
      message: String(pausedMatch.zone.pauseReason ||
        'Delivery is temporarily paused in this area. Choose another location.'),
      ...baseResult,
      baseDeliveryCharge: 0,
      deliveryCharge: 0,
      freeDeliveryAbove: numberOr(input.globalFreeDeliveryAbove, 299),
      minOrderAmount: 0,
    };
  }

  if (!selectedZone && config.restrictOrdersToSelectedAreas === true) {
    const anyActiveZones = zoneValues.some((zone) => zone && zone.enabled !== false);
    return {
      allowed: false,
      code: 'OUTSIDE_SERVICE_AREA',
      message: String(config.outsideAreaMessage ||
        (anyActiveZones
          ? 'Delivery is unavailable at this location. Choose a serviceable area.'
          : 'Delivery is unavailable because no active service areas are configured.')),
      ...baseResult,
      baseDeliveryCharge: 0,
      deliveryCharge: 0,
      freeDeliveryAbove: numberOr(input.globalFreeDeliveryAbove, 299),
      minOrderAmount: 0,
    };
  }

  const globalFee = Math.max(0, numberOr(input.globalDeliveryCharge, 25));
  const globalFreeAbove = Math.max(0, numberOr(input.globalFreeDeliveryAbove, 299));
  const globalMinOrder = Math.max(0, numberOr(input.globalMinOrderAmount, 0));
  const hasExplicitAreaPolicy = Object.keys(config).length > 0;
  const baseDeliveryCharge = selectedZone
    ? Math.max(0, numberOr(selectedZone.deliveryCharge, globalFee))
    : Math.max(0, numberOr(
        config.defaultFallbackCharge,
        hasExplicitAreaPolicy ? 35 : globalFee
      ));
  const freeDeliveryAbove = selectedZone
    ? Math.max(0, numberOr(selectedZone.freeDeliveryAbove, globalFreeAbove))
    : globalFreeAbove;
  const minOrderAmount = Math.max(
    globalMinOrder,
    selectedZone ? Math.max(0, numberOr(selectedZone.minOrderAmount, 0)) : 0
  );
  const freeDelivery = input.plusActive === true ||
    Math.max(0, numberOr(input.subtotal, 0)) >= freeDeliveryAbove;

  return {
    allowed: true,
    code: selectedZone ? 'SERVICE_AREA_MATCHED' : 'SERVICE_AREA_FALLBACK',
    message: '',
    ...baseResult,
    baseDeliveryCharge,
    deliveryCharge: freeDelivery ? 0 : baseDeliveryCharge,
    freeDeliveryAbove,
    minOrderAmount,
  };
}
