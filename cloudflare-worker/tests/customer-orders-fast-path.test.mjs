import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const worker = fs.readFileSync(path.join(root, 'cloudflare-worker/src/index.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
const api = fs.readFileSync(path.join(root, 'src/services/cloudflareApi.ts'), 'utf8');
const ordersIndexMigration = fs.readFileSync(path.join(root, 'cloudflare-worker/migrations/0015_customer_orders_fast_path_index.sql'), 'utf8');

test('Customer fast orders endpoint is authenticated and restricted to the caller', () => {
  const start = worker.indexOf('if (url.pathname === "/api/customer/orders"');
  const end = worker.indexOf('// CUSTOMER BOOTSTRAP:', start);
  assert.ok(start >= 0 && end > start, 'the orders fast path must be registered before bootstrap');
  const route = worker.slice(start, end);
  assert.ok(route.includes('getAuthUser(request, env)'), 'orders endpoint must authenticate the caller');
  assert.ok(route.includes('checkRole(authResult.user, ["customer"])'), 'only Customer accounts may call it');
  assert.ok(route.includes('WHERE customer_id=?'), 'SQL must be scoped to the authenticated customer');
  assert.ok(route.includes('ORDER BY created_at DESC') && route.includes('LIMIT 200'), 'return a bounded latest-order window');
  assert.ok(route.includes("meta.path='order_meta/'||o.id"), 'join only the metadata belonging to each returned order');
});

test('Customer fast orders endpoint returns the same card fields and joins items without catalog scans', () => {
  const start = worker.indexOf('if (url.pathname === "/api/customer/orders"');
  const end = worker.indexOf('// CUSTOMER BOOTSTRAP:', start);
  const route = worker.slice(start, end);
  for (const field of [
    'batchGroupId:', 'restaurantId:', 'deliveryUid:', 'status:',
    'subtotalAmount:', 'deliveryCharge:', 'totalAmount:', 'paymentStatus:',
    'paymentMode:', 'transactionId:', 'items:', 'createdAt:', 'updatedAt:',
    'customerLat:', 'customerLng:', 'address:', 'phone:', 'deliveryOtp:',
    'deliverySlot:row.order_notes || "EXPRESS_15"', 'cancelledBy:', 'cancelReason:'
  ]) {
    assert.ok(route.includes(field), `order response must preserve ${field}`);
  }
  assert.ok(route.includes('LEFT JOIN order_items oi ON oi.order_id=o.id'), 'item rows must be joined to the bounded order set');
  assert.ok(!route.includes('FROM products') && !route.includes('FROM stores'), 'live order polling must not scan the catalog');
  assert.ok(route.includes('orders[row.id].items.push'), 'joined item rows must be grouped back into each order card');
});

test('Orders tab uses the lightweight no-store endpoint on a bounded five-second foreground poll', () => {
  assert.ok(api.includes('"/api/customer/orders"'), 'API client must call the dedicated endpoint');
  assert.ok(api.includes('{ cache: "no-store" }'), 'status data must bypass stale browser caches');
  assert.ok(app.includes('getCustomerOrders'), 'App must use the lightweight API client');
  assert.ok(app.includes('window.setInterval(refresh, 5_000)'), 'Orders tab must refresh every five seconds');
  assert.ok(app.includes("activeTab !== 'orders'"), 'polling must stop outside the Orders tab');
  assert.ok(app.includes("document.visibilityState !== 'visible'"), 'hidden apps must not generate polling traffic');
});

test('local checkout and cancellation force an immediate order refresh', () => {
  const occurrences = app.match(/await refreshCustomerOrders\(true\);/g) || [];
  assert.equal(occurrences.length, 2, 'checkout and confirmed cancellation must each force a refresh');
  assert.ok(app.includes('if (!ordersHydratedRef.current) {\n          setCachedOrders(snapshot.orders'), 'bootstrap should only seed the initial order snapshot');
});


test('Customer fast-order lookup has a customer-scoped newest-first D1 index', () => {
  assert.ok(ordersIndexMigration.includes('CREATE INDEX IF NOT EXISTS idx_orders_customer_created_desc'), 'customer order refresh migration must create the composite index');
  assert.ok(ordersIndexMigration.includes('ON orders(customer_id, created_at DESC)'), 'composite index must match WHERE customer_id and ORDER BY created_at DESC');
});
