function validCoordinate(value, min, max) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function parseTime(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function distanceKm(lat1, lng1, lat2, lng2) {
  const radians = value => value * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) *
    Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * One customer checkout is one Rider trip, even when it contains several Store orders.
 * Store pickup timestamps determine the actual pickup sequence. The final leg ends at
 * the shared customer pin. The minimum is paid once per checkout, not once per Store.
 *
 * The result is split back across order rows so existing per-order ledger uniqueness,
 * earnings history and payout-allocation logic remain intact.
 */
export function calculateCheckoutTripEarning(orders, config = {}) {
  if (!Array.isArray(orders) || orders.length < 1 || orders.length > 20) {
    throw new Error("A checkout trip must contain between 1 and 20 Store orders");
  }

  const minimumPaise = Number(config.minimumPaise);
  const includedKm = Number(config.includedKm);
  const extraPerKmPaise = Number(config.extraPerKmPaise);
  const multiplier = Number(config.distanceRoadMultiplier ?? 1);
  const distanceEnabled = config.distanceEarningsEnabled !== false;

  if (!Number.isSafeInteger(minimumPaise) || minimumPaise <= 0 ||
      !Number.isFinite(includedKm) || includedKm < 0 ||
      !Number.isSafeInteger(extraPerKmPaise) || extraPerKmPaise < 0 ||
      !Number.isFinite(multiplier) || multiplier < 0.1 || multiplier > 5) {
    throw new Error("Invalid Admin Rider earning configuration");
  }

  const normalized = orders.map(order => {
    const storeLat = validCoordinate(order?.store_lat, -90, 90);
    const storeLng = validCoordinate(order?.store_lng, -180, 180);
    const customerLat = validCoordinate(order?.delivery_latitude, -90, 90);
    const customerLng = validCoordinate(order?.delivery_longitude, -180, 180);
    if (!String(order?.id || "").trim() || storeLat == null || storeLng == null ||
        customerLat == null || customerLng == null) {
      throw new Error("Every Store order needs a valid Store pin and customer delivery pin");
    }
    return { ...order, storeLat, storeLng, customerLat, customerLng };
  });

  const destination = normalized[0];
  for (const order of normalized.slice(1)) {
    if (Math.abs(order.customerLat - destination.customerLat) > 0.00001 ||
        Math.abs(order.customerLng - destination.customerLng) > 0.00001) {
      throw new Error("All Store orders in one checkout must share the same customer delivery pin");
    }
  }

  // Pickup verification records the real Store visitation sequence. Legacy rows
  // without timestamps fall back to checkout creation order, never client input.
  const hasPickupTimes = normalized.every(order => parseTime(order.pickup_verified_at) != null);
  const ordered = [...normalized].sort((a, b) => {
    const timeA = hasPickupTimes ? parseTime(a.pickup_verified_at) : parseTime(a.created_at);
    const timeB = hasPickupTimes ? parseTime(b.pickup_verified_at) : parseTime(b.created_at);
    return (timeA ?? 0) - (timeB ?? 0) || String(a.id).localeCompare(String(b.id));
  });

  const legs = ordered.map((order, index) => {
    const next = ordered[index + 1];
    const toLat = next ? next.storeLat : destination.customerLat;
    const toLng = next ? next.storeLng : destination.customerLng;
    return distanceKm(order.storeLat, order.storeLng, toLat, toLng) * multiplier;
  });
  const totalDistanceKm = legs.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(totalDistanceKm) || totalDistanceKm < 0 || totalDistanceKm > 1000) {
    throw new Error("Checkout route distance is invalid");
  }

  const extraKm = distanceEnabled
    ? Math.ceil(Math.max(0, totalDistanceKm - includedKm))
    : 0;
  const distanceBonusPaise = extraKm * extraPerKmPaise;
  const totalEarningPaise = minimumPaise + distanceBonusPaise;
  if (!Number.isSafeInteger(totalEarningPaise) || totalEarningPaise <= 0) {
    throw new Error("Calculated checkout Rider earning is invalid");
  }

  // Split the one trip minimum evenly; allocate the distance bonus by each
  // Store-to-Store / final-delivery leg. The last row receives rounding remainder.
  const baseEach = Math.floor(minimumPaise / ordered.length);
  const baseRemainder = minimumPaise - baseEach * ordered.length;
  const totalLegDistance = legs.reduce((sum, value) => sum + value, 0);
  let bonusAllocated = 0;
  const allocations = ordered.map((order, index) => {
    const baseShare = baseEach + (index === ordered.length - 1 ? baseRemainder : 0);
    const bonusShare = index === ordered.length - 1
      ? distanceBonusPaise - bonusAllocated
      : totalLegDistance > 0
        ? Math.floor(distanceBonusPaise * legs[index] / totalLegDistance)
        : 0;
    bonusAllocated += bonusShare;
    return {
      orderId: String(order.id),
      distanceKm: legs[index],
      earningPaise: baseShare + bonusShare,
      pickupVerifiedAt: order.pickup_verified_at || null
    };
  });

  if (allocations.reduce((sum, item) => sum + item.earningPaise, 0) !== totalEarningPaise) {
    throw new Error("Checkout trip earnings allocation did not reconcile");
  }

  return {
    checkoutGroupId: String(ordered[0].batch_group_id || ordered[0].id),
    totalDistanceKm,
    totalEarningPaise,
    allocations
  };
}
