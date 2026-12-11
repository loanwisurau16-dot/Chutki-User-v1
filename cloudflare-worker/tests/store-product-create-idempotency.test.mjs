import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function storeProductCreateRoute() {
  const start = worker.indexOf("// POST: ADD PRODUCT");
  const end = worker.indexOf("const productId = productPath.slice", start);
  assert.ok(start >= 0 && end > start, "Store product create route boundaries must exist");
  return worker.slice(start, end);
}

test("Store product create validates and scopes the idempotency key", () => {
  const route = storeProductCreateRoute();
  assert.ok(route.includes('String(body.request_id || "").trim()'));
  assert.ok(route.includes("store_product_create_requests"));
  assert.ok(route.includes("store_id = ? AND request_id = ?"));
  assert.ok(route.includes("PRIMARY KEY (store_id, request_id)") === false,
    "The primary key belongs in the D1 migration, not runtime SQL");
});

test("Store product replay returns the original product without inserting another row", () => {
  const route = storeProductCreateRoute();
  const batchStart = route.indexOf("await env.DB.batch([");
  const batchEnd = route.indexOf("]);", batchStart);
  assert.ok(batchStart >= 0 && batchEnd > batchStart, "Idempotent create must use one D1 batch");
  const batch = route.slice(batchStart, batchEnd);
  assert.ok(batch.indexOf("INSERT OR IGNORE INTO store_product_create_requests") >= 0,
    "The per-Store request key must be claimed once");
  assert.ok(batch.indexOf("INSERT INTO products") > batch.indexOf("INSERT OR IGNORE INTO store_product_create_requests"),
    "The product insert must follow the unique request-key claim");
  assert.ok(batch.includes("WHERE EXISTS ("), "Only the request-key owner may create the product");
  assert.ok(batch.includes("product_id = ?"), "A replay cannot create a second product ID");
  assert.ok(route.includes("SELECT product_id FROM store_product_create_requests"),
    "The replay response must return the original product ID");
  assert.ok(route.includes('duplicate ? 200 : 201'));
  assert.ok(route.includes("Compatibility path for older Store app versions"),
    "Older clients without request IDs must remain compatible");
});
