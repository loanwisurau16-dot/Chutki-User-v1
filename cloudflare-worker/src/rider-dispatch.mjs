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
