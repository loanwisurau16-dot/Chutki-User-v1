import test from "node:test";
import assert from "node:assert/strict";
import {
  getDeliveryPinCacheKey,
  isValidDeliveryPin,
  normalizeDeliveryAddress,
  parsePhotonFeatures,
} from "./deliveryLocation";

test("normalizes the address key used to match a stored pin to the edited address", () => {
  assert.equal(
    normalizeDeliveryAddress("  11K, Oxiguri,  Gossaigaon, Kokrajhar "),
    "11k, oxiguri, gossaigaon, kokrajhar",
  );
  assert.equal(normalizeDeliveryAddress(""), "");
});

test("validates latitude and longitude before allowing an order pin", () => {
  assert.equal(isValidDeliveryPin(26.44, 89.97), true);
  assert.equal(isValidDeliveryPin("26.44", "89.97"), true);
  assert.equal(isValidDeliveryPin(91, 89.97), false);
  assert.equal(isValidDeliveryPin(26.44, 181), false);
  assert.equal(isValidDeliveryPin(Number.NaN, 89.97), false);
  assert.equal(isValidDeliveryPin(0, 0), false);
});

test("parses Photon GeoJSON coordinate order and keeps only valid India results", () => {
  const pins = parsePhotonFeatures([
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [89.97, 26.44] },
      properties: {
        name: "Oxiguri",
        city: "Gossaigaon",
        district: "Kokrajhar",
        state: "Assam",
        postcode: "783360",
        country: "India",
      },
    },
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [89.98, 26.45] },
      properties: { name: "Wrong country", country: "Bangladesh" },
    },
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [250, 120] },
      properties: { name: "Invalid coordinates", country: "India" },
    },
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [89.97, 26.44] },
      properties: { name: "Duplicate", country: "India" },
    },
  ], "11k, Oxiguri, Gossaigaon, Kokrajhar");

  assert.equal(pins.length, 1);
  assert.equal(pins[0].lat, 26.44);
  assert.equal(pins[0].lng, 89.97);
  assert.equal(pins[0].source, "PHOTON");
  assert.equal(pins[0].addressKey, "11k, oxiguri, gossaigaon, kokrajhar");
  assert.match(pins[0].locationLink, /maps\?q=26\.440000,89\.970000/);
  assert.match(pins[0].label, /Oxiguri/);
  assert.match(pins[0].label, /Assam/);
});

test("empty and irrelevant geocoder responses do not create a delivery pin", () => {
  assert.deepEqual(parsePhotonFeatures(null, "11k, Oxiguri"), []);
  assert.deepEqual(parsePhotonFeatures([], "11k, Oxiguri"), []);
  assert.deepEqual(parsePhotonFeatures([
    {
      geometry: { coordinates: [89.97, 26.44] },
      properties: { country: "India" },
    },
  ], "11k, Oxiguri"), []);
});

test("manual address geocoder cache key is stable without storing the raw address in the key", () => {
  const first = getDeliveryPinCacheKey("11K, Oxiguri, Gossaigaon");
  const second = getDeliveryPinCacheKey(" 11k,  oxiguri, gossaigaon ");
  assert.equal(first, second);
  assert.match(first, /^chutki_photon_pin_v1_[0-9a-f]+$/);
  assert.ok(!first.includes("oxiguri"));
});
