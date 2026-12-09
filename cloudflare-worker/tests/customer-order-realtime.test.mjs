import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const worker = fs.readFileSync(path.join(root, "cloudflare-worker/src/index.js"), "utf8");
const room = fs.readFileSync(path.join(root, "cloudflare-worker/src/customer-order-events.mjs"), "utf8");
const api = fs.readFileSync(path.join(root, "src/services/cloudflareApi.ts"), "utf8");
const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `Missing section boundary: ${startMarker}`);
  return source.slice(start, end);
}

test("Customer order room uses Durable Object WebSocket Hibernation APIs", () => {
  assert.ok(room.includes("extends DurableObject"), "the room must be a Durable Object class");
  assert.ok(room.includes("this.ctx.acceptWebSocket(server, [\"customer-orders\"])"), "server sockets must use the hibernation accept API with a stable tag");
  assert.ok(room.includes('this.ctx.getWebSockets("customer-orders")'), "broadcasts must use the tagged hibernatable socket list");
  assert.ok(!room.includes("server.accept()"), "do not use the non-hibernating WebSocket accept path");
  assert.ok(!room.includes("server.addEventListener"), "hibernatable sockets must use Durable Object event methods, not socket listeners");
  assert.ok(room.includes('"/api/customer/orders/live"'), "the room must accept only the Worker-forwarded live route");
});

test("Order push payload is only an invalidation signal, never customer/order data", () => {
  const message = section(room, "async publishOrderChanged()", "async webSocketMessage");
  assert.ok(message.includes('type: "orders_changed"'), "room must publish a typed refresh hint");
  assert.ok(message.includes("sentAt: Date.now()"), "event timestamp should be available for diagnostics");
  for (const sensitiveField of ["customerId", "customer_id", "address", "phone", "deliveryOtp", "pickupCode", "amount", "orderId", "status:"]) {
    assert.ok(!message.includes(sensitiveField), `push payload must not include ${sensitiveField}`);
  }
});

test("WebSocket ticket is short-lived, customer-only and revalidated against the live account", () => {
  assert.ok(worker.includes("async function makeCustomerOrdersSocketTicket"), "Worker must sign a dedicated WebSocket ticket");
  assert.ok(worker.includes("const expiresAt = now + 90"), "WebSocket ticket lifetime must be short");
  assert.ok(worker.includes('typ: "customer_orders_ws"'), "ticket must be purpose-bound");
  const routes = section(worker, 'if (url.pathname === "/api/customer/orders/live-ticket"', "// CUSTOMER ORDERS FAST PATH:");
  assert.ok(routes.includes("getAuthUser(request, env)"), "ticket creation must require a valid customer session");
  assert.ok(routes.includes('checkRole(authResult.user, ["customer"])'), "only Customers can issue tickets");
  assert.ok(routes.includes("ticketPayload.typ !== \"customer_orders_ws\""), "socket upgrade must reject tokens not issued for this channel");
  assert.ok(routes.includes("getAuthUser(authRequest, env)"), "the short-lived ticket must be checked against current D1 account status/token version");
  assert.ok(routes.includes("env.ORDER_EVENTS.getByName(authResult.user.id)"), "Durable Object room identity must come from authenticated server-side user ID");
  assert.ok(routes.includes("return room.fetch(request)"), "the authenticated WebSocket upgrade must be forwarded to that customer's room");
  assert.ok(!routes.includes("url.searchParams.get(\"ticket\")"), "tickets must not be placed in URLs");
});

test("Order invalidations resolve Customer ownership from committed D1 order IDs", () => {
  const publisher = section(worker, "async function publishCustomerOrderChanges", "function scheduleCustomerOrderChanges");
  assert.ok(publisher.includes("SELECT DISTINCT customer_id FROM orders WHERE id IN"), "publisher must map only affected order IDs to customers through D1");
  assert.ok(publisher.includes("env.ORDER_EVENTS.getByName(customerId)"), "publisher must fan out to per-customer rooms, not one global socket room");
  assert.ok(publisher.includes("room.publishOrderChanged()"), "publisher must call the room's invalidation RPC");
  const schedule = section(worker, "function scheduleCustomerOrderChanges", "export default {");
  assert.ok(schedule.includes("ctx.waitUntil(publish)"), "push delivery must survive request completion");
  assert.ok(schedule.includes(".catch(error =>"), "push failure must be isolated from a successfully committed order mutation");
});

test("Store, Rider, Admin and Customer order mutations schedule push only after D1 commits", () => {
  const hooks = [
    ["if (action === \"checkout\")", "if (action === \"favorite_item\"", "orderRows.map(order => order.id)"],
    ["if (action === \"cancel_order\")", "if (action === \"tip_order\")", "[orderId], ctx"],
    ["// STORE: ORDER STATUS TRANSITIONS", "// STORE: REJECT ORDER BEFORE PICKUP ONLY", "dispatchResult.assignedOrders"],
    ["// STORE: REJECT ORDER BEFORE PICKUP ONLY", "// STORE: PRODUCT IMAGE UPLOAD", "[orderId], ctx"],
    ["// STORE: MARK ORDER READY FOR PICKUP", "// RIDER: VERIFY STORE-ISSUED RANDOM PICKUP CODE.", "dispatchResult.assignedOrders"],
    ["// RIDER: ACCEPT ASSIGNED ORDERS.", "// RIDER: PASS A PRE-PICKUP TRIP", "expandedIds, ctx"],
    ["// RIDER: PASS A PRE-PICKUP TRIP", "// RIDER: START THE DELIVERY LEG", "ids, ctx"],
    ["// RIDER: START THE DELIVERY LEG", "// RIDER: COMPLETE MULTIPLE ASSIGNED DELIVERIES.", "ids, ctx"],
    ["// RIDER: COMPLETE MULTIPLE ASSIGNED DELIVERIES.", "// RIDER: ORDER LIVE LOCATION UPDATE + OPTIONAL TRAIL.", "prepared.map(order => order.id)"],
    ["// RIDER: VERIFY STORE-ISSUED RANDOM PICKUP CODE.", "// LEGACY RIDER: SINGLE-ORDER DELIVERY COMPLETION.", "[orderId], ctx"],
    ['if (url.pathname === "/api/admin/orders/status"', "// ADMIN: CORRECT CUSTOMER DELIVERY PIN.", "dispatchResult.assignedOrders"],
    ['if (url.pathname === "/api/admin/orders/assign-rider"', "// ADMIN: LIST RIDERS (read-only)", "groupRows.map(row => row.id)"],
    ['if (b.action === "order-cancel-refund")', 'if (b.action === "order-note-update")', "[oid], ctx"],
    ['if (b.action === "upi-payment-review")', 'if (b.action === "feedback-resolve")', "groupRows.map(row => row.id)"],
  ];
  for (const [start, end, expected] of hooks) {
    const block = section(worker, start, end);
    assert.ok(block.includes("scheduleCustomerOrderChanges(env,"), `missing order invalidation hook after ${start}`);
    assert.ok(block.includes(expected), `hook should cover its committed checkout/order IDs for ${start}`);
  }
});

test("Customer API subscribes with a short-lived subprotocol ticket and reconnects safely", () => {
  assert.ok(api.includes('"/api/customer/orders/live-ticket"'), "browser must obtain a short-lived ticket through the authenticated HTTP API");
  assert.ok(api.includes('"/api/customer/orders/live"'), "browser must connect to the live channel");
  assert.ok(api.includes('"ticket." + result.ticket'), "ticket must be carried as a WebSocket subprotocol, not a query string");
  assert.ok(api.includes('"chutki-orders-v1"'), "client and server must negotiate the same protocol");
  assert.ok(api.includes("Math.min(30_000"), "reconnect delay must be capped");
  assert.ok(api.includes('document.visibilityState === "visible"'), "hidden tabs must not reconnect");
  assert.ok(api.includes("navigator.onLine"), "offline clients must not reconnect");
  assert.ok(api.includes('message.type === "orders_changed"'), "only the generic invalidation message should trigger a refresh");
  assert.ok(api.includes('current.close(1000, "Customer Orders tab inactive")'), "inactive connection must close cleanly");
});

test("Orders tab listens for push events and retains bounded polling as a safety fallback", () => {
  assert.ok(app.includes("subscribeCustomerOrderUpdates"), "Customer Orders tab must subscribe to the live channel");
  assert.ok(app.includes("refreshCustomerOrders(true)"), "every push must force an authenticated D1 snapshot refresh");
  assert.ok(app.includes("customerOrderSocketConnected ? 60_000 : hasActiveCustomerOrders ? 2_000 : 5_000"), "connected clients must keep only a one-minute missed-event safety refresh, falling back to two/five-second polling when disconnected");
  assert.ok(app.includes("unsubscribe()"), "leaving the Orders tab must remove the connection and listeners");
});
