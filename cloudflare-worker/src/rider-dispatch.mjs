function coordinate(value, min, max) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRadians = value => value * Math.PI / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
    Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Select the least-loaded eligible Rider; use distance from the Store as a
 * tie-breaker. Eligibility itself is enforced in the authoritative D1 query
 * and re-checked atomically immediately before assigning the order.
 */
export function chooseRiderCandidate(order, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const storeLat = coordinate(order?.store_lat, -90, 90);
  const storeLng = coordinate(order?.store_lng, -180, 180);
  const hasStorePin = storeLat != null && storeLng != null;

  const isCodOrder = String(order?.payment_status || "").toLowerCase() === "cod";
  const ranked = candidates
    .filter(candidate => {
      if (!candidate || !String(candidate.id || "").trim()) return false;
      // COD restriction applies to COD collection only; prepaid orders remain eligible.
      return !isCodOrder || Number(candidate.cod_assignment_restricted || 0) !== 1;
    })
    .map(candidate => {
      const lat = coordinate(candidate.latitude ?? candidate.current_latitude, -90, 90);
      const lng = coordinate(candidate.longitude ?? candidate.current_longitude, -180, 180);
      if (lat == null || lng == null) return null;
      const load = Math.max(0, Number(candidate.active_order_count) || 0);
      const distance = hasStorePin
        ? haversineKm(storeLat, storeLng, lat, lng)
        : Number.POSITIVE_INFINITY;
      const seenAt = Date.parse(String(candidate.last_seen || ""));
      return { candidate, load, distance, seenAt: Number.isFinite(seenAt) ? seenAt : 0 };
    })
    .filter(Boolean)
    .sort((a, b) =>
      a.load - b.load ||
      a.distance - b.distance ||
      b.seenAt - a.seenAt ||
      String(a.candidate.id).localeCompare(String(b.candidate.id))
    );

  return ranked[0]?.candidate || null;
}

/**
 * Server-side Store arrival gate for revealing pickup credentials.
 * GPS must be no older than 30 seconds, accuracy <= 50m and distance <= 150m.
 */
export function isWithinStorePickupGeofence(input, nowMs = Date.now()) {
  const seenAt = Date.parse(String(input?.gps_last_seen || ""));
  const ageMs = nowMs - seenAt;
  const accuracy = Number(input?.gps_accuracy);
  const riderLat = input?.rider_current_latitude == null ? Number.NaN : Number(input.rider_current_latitude);
  const riderLng = input?.rider_current_longitude == null ? Number.NaN : Number(input.rider_current_longitude);
  const storeLat = input?.store_latitude == null ? Number.NaN : Number(input.store_latitude);
  const storeLng = input?.store_longitude == null ? Number.NaN : Number(input.store_longitude);
  if (!Number.isFinite(ageMs) || ageMs < -5000 || ageMs > 30000 ||
      !Number.isFinite(accuracy) || accuracy <= 0 || accuracy > 50 ||
      !Number.isFinite(riderLat) || Math.abs(riderLat) > 90 ||
      !Number.isFinite(riderLng) || Math.abs(riderLng) > 180 ||
      !Number.isFinite(storeLat) || Math.abs(storeLat) > 90 ||
      !Number.isFinite(storeLng) || Math.abs(storeLng) > 180) return false;
  return haversineKm(riderLat, riderLng, storeLat, storeLng) <= 0.15;
}
