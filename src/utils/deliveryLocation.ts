export interface DeliveryPin {
  lat: number;
  lng: number;
  locationLink: string;
  addressKey: string;
  label: string;
  source: "GPS" | "PROFILE" | "PHOTON";
}

export interface PhotonFeature {
  type?: string;
  geometry?: {
    type?: string;
    coordinates?: unknown;
  };
  properties?: Record<string, unknown>;
}

export function normalizeDeliveryAddress(value: unknown): string {
  return String(value || "").toLocaleLowerCase("en-IN").replace(/\s+/g, " ").trim();
}

export function getDeliveryPinCacheKey(address: unknown): string {
  const normalized = normalizeDeliveryAddress(address);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `chutki_photon_pin_v1_${(hash >>> 0).toString(16)}`;
}

export function isValidDeliveryPin(lat: unknown, lng: unknown): boolean {
  const latitude = Number(lat);
  const longitude = Number(lng);
  return Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 && latitude <= 90 &&
    longitude >= -180 && longitude <= 180 &&
    !(latitude === 0 && longitude === 0);
}

function asCleanText(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
}

export function parsePhotonFeatures(
  features: unknown,
  address: string,
): DeliveryPin[] {
  if (!Array.isArray(features)) return [];
  const addressKey = normalizeDeliveryAddress(address);
  if (!addressKey) return [];

  const output: DeliveryPin[] = [];
  const seen = new Set<string>();

  for (const item of features as PhotonFeature[]) {
    if (!item || typeof item !== "object") continue;
    const coords = item.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;

    // Photon uses GeoJSON coordinate order: [longitude, latitude].
    const lng = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!isValidDeliveryPin(lat, lng)) continue;

    const props = item.properties || {};
    const country = asCleanText(props.country);
    // When the geocoder supplies a country, reject results outside India.
    if (country && !/^india$/i.test(country)) continue;

    const street = asCleanText(props.street);
    const houseNumber = asCleanText(props.housenumber);
    const road = [houseNumber, street].filter(Boolean).join(" ");
    const name = asCleanText(props.name);
    const locality = asCleanText(props.locality || props.suburb || props.neighbourhood);
    const city = asCleanText(props.city || props.town || props.village);
    const district = asCleanText(props.district || props.county);
    const state = asCleanText(props.state);
    const postcode = asCleanText(props.postcode);

    const title = name || road || locality || city || district;
    if (!title) continue;

    const parts = [road, locality, city, district, state, postcode, country]
      .filter((part, index, all) => Boolean(part) && all.indexOf(part) === index);
    const label = [title, ...parts.filter(part => part !== title)].join(", ").slice(0, 220);
    const roundedKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    if (seen.has(roundedKey)) continue;
    seen.add(roundedKey);

    output.push({
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      locationLink: `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`,
      addressKey,
      label,
      source: "PHOTON",
    });
    if (output.length >= 5) break;
  }

  return output;
}
