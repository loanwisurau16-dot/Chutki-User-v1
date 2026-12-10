import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const worker = fs.readFileSync(path.join(root, "cloudflare-worker/src/index.js"), "utf8");

test("Admin D1 quota failures return a distinct retry-after-reset error without hiding stored-data safety", () => {
  assert.ok(worker.includes("function adminD1ReadFailure(error, fallbackMessage, operation)"));
  assert.ok(worker.includes("exceeded D1's free tier daily row read limit"));
  assert.ok(worker.includes('code: "D1_DAILY_READ_LIMIT"'));
  assert.ok(worker.includes("Stored data is safe."));
  assert.ok(worker.includes("00:00 UTC (05:30 IST)"));
  assert.ok(worker.includes("}, 503);"));
});

test("Large Admin dashboard and frequent read routes preserve the D1 quota error code", () => {
  for (const operation of [
    '"dashboard-data"',
    '"admin-orders"',
    '"admin-riders"',
    '"rider-security-logs"',
    '"admin-documents"',
    '"financial-summary"',
    '"rider-kyc"',
    '"rider-sos"',
    '"rider-earnings"',
  ]) {
    assert.ok(worker.includes(operation), "Missing Admin D1 quota operation marker: " + operation);
  }
  assert.ok(worker.includes('adminD1ReadFailure(error, "Could not load Admin dashboard data from D1", "dashboard-data")'));
  assert.ok(worker.includes('adminD1ReadFailure(error, "Could not fetch admin orders", "admin-orders")'));
});

test("Admin D1 dashboard quota handler does not mutate order or payout data", () => {
  const start = worker.indexOf('if (url.pathname === "/api/admin/dashboard-data"');
  const end = worker.indexOf("// ADMIN CONFIG DOCUMENT API", start);
  assert.ok(start >= 0 && end > start, "Dashboard data route must be present");
  const route = worker.slice(start, end);
  const catchBlock = route.slice(route.lastIndexOf("} catch (error)"));
  assert.ok(catchBlock.includes("adminD1ReadFailure"));
  assert.ok(!/\\b(?:INSERT|UPDATE|DELETE|REPLACE)\\s+(?:INTO\\s+)?(?:orders|store_payouts|rider_payout_requests)\\b/i.test(catchBlock));
});
