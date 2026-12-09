import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const customerApp = fs.readFileSync(path.resolve(here, "../../src/App.tsx"), "utf8");
const checkoutUi = fs.readFileSync(path.resolve(here, "../../src/components/CheckoutAndActionModals.tsx"), "utf8");

const checkoutStart = worker.indexOf('if (action === "checkout")');
const checkoutEnd = worker.indexOf('if (action === "favorite_item"', checkoutStart);
assert.ok(checkoutStart >= 0 && checkoutEnd > checkoutStart, "Customer checkout route must exist");
const checkout = worker.slice(checkoutStart, checkoutEnd);

test("checkout resolves a complete customer drop pin before creating orders", () => {
  assert.ok(checkout.includes("body.lat ?? body.latitude"));
  assert.ok(checkout.includes("body.lng ?? body.longitude"));
  assert.ok(checkout.includes("sameSavedAddress"));
  assert.ok(checkout.includes("normalizeAddress(address) === normalizeAddress(savedProfile.address)"));
  assert.ok(checkout.includes("savedProfile.lat") && checkout.includes("savedProfile.lng"));
  assert.ok(checkout.includes("Delivery map pin is missing. Select the customer's exact delivery location"));
});

test("checkout validates coordinates and never substitutes Rider live GPS", () => {
  assert.ok(checkout.includes("deliveryLatitude < -90 || deliveryLatitude > 90"));
  assert.ok(checkout.includes("deliveryLongitude < -180 || deliveryLongitude > 180"));
  assert.ok(checkout.includes('locationLink.match(/@'));
  assert.ok(checkout.includes("if (deliveryLatitude == null || deliveryLongitude == null"));
  assert.ok(!checkout.includes("rider_latitude") && !checkout.includes("current_latitude"));
});

test("orders and order metadata persist the resolved drop pin, not raw nullable request fields", () => {
  const insertAt = checkout.indexOf("INSERT INTO orders(");
  const metaAt = checkout.indexOf('JSON.stringify({batchGroupId:groupId,address,phone,locationLink:String(body.locationLink||""),lat:deliveryLatitude,lng:deliveryLongitude');
  assert.ok(insertAt >= 0, "Order insert must exist");
  assert.ok(metaAt > insertAt, "Resolved coordinates must also be stored in order metadata");
  const orderInsert = checkout.slice(insertAt, metaAt);
  assert.ok(orderInsert.includes("deliveryLatitude,deliveryLongitude"));
  assert.ok(!orderInsert.includes("body.lat??null,body.lng??null"));
});

test("Admin delivery-pin repair is role-protected, status-guarded and audited", () => {
  const start = worker.indexOf('if (url.pathname === "/api/admin/orders/location"');
  const end = worker.indexOf("// ADMIN: LIST ORDERS (read-only)", start);
  assert.ok(start >= 0 && end > start, "Admin order location route must exist");
  const route = worker.slice(start, end);
  for (const token of [
    'getAuthUser(request, env)',
    'checkRole(authResult.user, ["admin"])',
    'latitude < -90 || latitude > 90',
    'longitude < -180 || longitude > 180',
    "LOWER(status) NOT IN ('delivered','cancelled','rejected')",
    "INSERT INTO order_events",
    "INSERT INTO admin_audit_logs",
    "await env.DB.batch(["
  ]) assert.ok(route.includes(token), "Missing Admin coordinate repair safeguard: " + token);
});

test("Rider completion still calculates earnings only from saved order and Store coordinates", () => {
  const start = worker.indexOf('if(url.pathname==="/api/rider/complete-orders"');
  const end = worker.indexOf("// RIDER: ORDER LIVE LOCATION UPDATE", start);
  assert.ok(start >= 0 && end > start, "Rider complete-orders route must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes("o.delivery_latitude") && route.includes("o.delivery_longitude"));
  assert.ok(route.includes("s.latitude AS store_lat") && route.includes("s.longitude AS store_lng"));
  assert.ok(route.includes("Order delivery coordinates are missing"));
  assert.ok(!route.includes("rider_latitude") && !route.includes("rider_longitude"));
});

test("manual checkout address must attach a matching pin before Place Order", () => {
  assert.ok(checkoutUi.includes("https://photon.komoot.io/api/"), "manual address lookup must be user-triggered through Photon");
  assert.ok(checkoutUi.includes("onClick={() => onFetchGps(address)}"), "Current GPS must be pinned to the address currently in the form");
  assert.ok(checkoutUi.includes("!matchingDeliveryPin"), "Place Order must stay disabled without a pin matching the typed address");
  assert.ok(checkoutUi.includes("parsePhotonFeatures(data.features, cleanAddress)"), "manual address results must be validated before selection");
  assert.ok(checkoutUi.includes("lat: matchingDeliveryPin?.lat") && checkoutUi.includes("lng: matchingDeliveryPin?.lng"), "the selected map pin must be included in the checkout request");
  assert.ok(customerApp.includes("lat: deliveryLatitude") && customerApp.includes("lng: deliveryLongitude"), "App must send the selected pin coordinates to the Worker");
  assert.ok(customerApp.includes("normalizeDeliveryAddress(address)"), "saved GPS pins must be matched to the exact normalized delivery address");
  assert.ok(!customerApp.includes("lat: detectedLat,\n        lng: detectedLng"), "Home's live sorting GPS must not silently become a manual delivery pin");
});
