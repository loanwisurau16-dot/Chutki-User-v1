import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const worker = fs.readFileSync(path.join(root, "cloudflare-worker/src/index.js"), "utf8");

test("Admin dashboard Store payout rows include the current Store profile UPI", () => {
  const routeStart = worker.indexOf('if (url.pathname === "/api/admin/dashboard-data"');
  assert.ok(routeStart >= 0, "Admin dashboard read route must exist");
  const route = worker.slice(routeStart, routeStart + 14_000);
  const payoutQueryStart = route.indexOf("SELECT sp.id,sp.store_id");
  assert.ok(payoutQueryStart >= 0, "Store payout query must exist in Admin dashboard");
  const payoutQueryEnd = route.indexOf('.all()', payoutQueryStart);
  assert.ok(payoutQueryEnd > payoutQueryStart, "Store payout query must execute");
  const query = route.slice(payoutQueryStart, payoutQueryEnd);
  assert.ok(query.includes("s.upi_id AS store_upi_id"),
    "Admin payout view must read UPI from the current stores.upi_id profile field");
  assert.ok(query.includes("s.phone AS store_phone"),
    "Admin payout view must include the current Store contact phone");
  assert.ok(query.includes("LEFT JOIN stores s ON s.id=sp.store_id"),
    "Payout request must be joined to its exact Store profile");
});
