import { haversineKm } from "./rider-dispatch.mjs";

const MAX_GPS_AGE_MS = 60_000;
const MAX_GPS_ACCURACY_METERS = 100;
export const PICKUP_ARRIVAL_RADIUS_METERS = 150;

/**
 * A pickup code is unlocked only for the authenticated Rider currently assigned
 * to an accepted, ready order, with a recent accurate GPS fix near that Store.
 * This is a server-side gate; client-side distance checks are display-only.
 */
export function getPickupArrivalState(order, nowMs = Date.now()) {
  const status = String(order?.status || "").toLowerCase();
  if (status !== "ready_for_pickup") return { arrived: false, reason: "WAITING_FOR_STORE_READY" };

  const acceptedAt = Date.parse(String(order?.rider_accepted_at || ""));
  if (!Number.isFinite(acceptedAt)) return { arrived: false, reason: "RIDER_MUST_ACCEPT_ORDER" };

  const seenAt = Date.parse(String(order?.rider_last_seen || ""));
  if (!Number.isFinite(seenAt) || seenAt > nowMs + 5_000 || nowMs - seenAt > MAX_GPS_AGE_MS) {
    return { arrived: false, reason: "GPS_NOT_FRESH" };
  }

  const accuracy = Number(order?.rider_gps_accuracy);
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > MAX_GPS_ACCURACY_METERS) {
    return { arrived: false, reason: "GPS_ACCURACY_LOW" };
  }

  const riderLat = Number(order?.rider_latitude);
  const riderLng = Number(order?.rider_longitude);
  const storeLat = Number(order?.store_latitude);
  const storeLng = Number(order?.store_longitude);
  if (![riderLat, riderLng, storeLat, storeLng].every(Number.isFinite) ||
      Math.abs(riderLat) > 90 || Math.abs(storeLat) > 90 ||
      Math.abs(riderLng) > 180 || Math.abs(storeLng) > 180) {
    return { arrived: false, reason: "STORE_GPS_UNAVAILABLE" };
  }

  const distanceMeters = haversineKm(riderLat, riderLng, storeLat, storeLng) * 1000;
  if (!Number.isFinite(distanceMeters) || distanceMeters > PICKUP_ARRIVAL_RADIUS_METERS) {
    return {
      arrived: false,
      reason: "MOVE_CLOSER_TO_STORE",
      distance_meters: Math.round(distanceMeters)
    };
  }

  return {
    arrived: true,
    reason: "ARRIVED_AT_STORE",
    distance_meters: Math.round(distanceMeters)
  };
}
