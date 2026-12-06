import test from "node:test";
import assert from "node:assert/strict";
import { getPickupArrivalState, PICKUP_ARRIVAL_RADIUS_METERS } from "../src/pickup-arrival.mjs";

const now = Date.parse("2026-12-06T12:00:00.000Z");
const valid = {
  status: "ready_for_pickup",
  rider_accepted_at: "2026-12-06T11:59:00.000Z",
  rider_last_seen: "2026-12-06T11:59:55.000Z",
  rider_gps_accuracy: 20,
  rider_latitude: 26.4524,
  rider_longitude: 89.9723,
  store_latitude: 26.4524,
  store_longitude: 89.9723
};

test("Pickup code unlock requires Rider acceptance and Store ready state", () => {
  assert.equal(getPickupArrivalState({...valid, status:"preparing"}, now).reason, "WAITING_FOR_STORE_READY");
  assert.equal(getPickupArrivalState({...valid, rider_accepted_at:null}, now).reason, "RIDER_MUST_ACCEPT_ORDER");
});

test("Pickup code unlocks only within the 150m Store arrival radius", () => {
  const state = getPickupArrivalState(valid, now);
  assert.equal(state.arrived, true);
  assert.equal(state.reason, "ARRIVED_AT_STORE");
  assert.equal(PICKUP_ARRIVAL_RADIUS_METERS, 150);
  const far = getPickupArrivalState({...valid, rider_latitude:26.4550}, now);
  assert.equal(far.arrived, false);
  assert.equal(far.reason, "MOVE_CLOSER_TO_STORE");
});

test("Pickup code stays locked for stale, missing or inaccurate GPS", () => {
  assert.equal(getPickupArrivalState({...valid, rider_last_seen:"2026-12-06T11:58:00.000Z"}, now).reason, "GPS_NOT_FRESH");
  assert.equal(getPickupArrivalState({...valid, rider_last_seen:null}, now).reason, "GPS_NOT_FRESH");
  assert.equal(getPickupArrivalState({...valid, rider_gps_accuracy:150}, now).reason, "GPS_ACCURACY_LOW");
  assert.equal(getPickupArrivalState({...valid, store_latitude:null}, now).reason, "STORE_GPS_UNAVAILABLE");
});
