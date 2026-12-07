import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { resolveStorePayoutLimits } from "../src/store-payout-limits.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

test("Store payout limits default to the Admin panel's documented defaults", () => {
  assert.deepEqual(resolveStorePayoutLimits({}), {
    minPayoutPaise: 1000,
    maxPayoutPaise: 5000000
  });
});

test("Store payout limits follow Admin-configured minimum and maximum in paise", () => {
  assert.deepEqual(resolveStorePayoutLimits({ minStorePayout: 250, maxStorePayout: 12500 }), {
    minPayoutPaise: 25000,
    maxPayoutPaise: 1250000
  });
});

test("A zero minimum is supported when explicitly configured by Admin", () => {
  assert.deepEqual(resolveStorePayoutLimits({ minStorePayout: 0, maxStorePayout: 75 }), {
    minPayoutPaise: 0,
    maxPayoutPaise: 7500
  });
});

test("Invalid, inverted and unsafe Admin payout limits fail closed", () => {
  for (const settings of [
    { minStorePayout: -1, maxStorePayout: 100 },
    { minStorePayout: 100, maxStorePayout: 99 },
    { minStorePayout: Number.NaN, maxStorePayout: 100 },
    { minStorePayout: 0, maxStorePayout: Number.POSITIVE_INFINITY },
    { minStorePayout: 0, maxStorePayout: Number.MAX_SAFE_INTEGER }
  ]) {
    assert.throws(() => resolveStorePayoutLimits(settings));
  }
});

test("Store payout POST route enforces the Admin-owned limits server-side", () => {
  const earningsStart = worker.indexOf('if (url.pathname === "/api/store/earnings" && request.method === "GET")');
  const earningsEnd = worker.indexOf("// STORE: PAYOUT REQUESTS", earningsStart);
  assert.ok(earningsStart >= 0 && earningsEnd > earningsStart, "Store earnings GET route is missing");
  const earningsRoute = worker.slice(earningsStart, earningsEnd);
  assert.ok(!earningsRoute.includes("resolveStorePayoutLimits"), "Payout limits must not run inside earnings GET");
  assert.ok(!earningsRoute.includes("amountPaise"), "Earnings GET must not reference checkout/payout POST variables");
  const start = worker.indexOf('if (url.pathname === "/api/store/payouts" && request.method === "POST")');
  const end = worker.indexOf("// STORE: OPEN/CLOSED STATUS", start);
  assert.ok(start >= 0 && end > start, "Store payout POST route is missing");
  const route = worker.slice(start, end);
  assert.ok(route.includes("resolveStorePayoutLimits(settings)"));
  assert.ok(route.includes("amountPaise < payoutLimits.minPayoutPaise"));
  assert.ok(route.includes("amountPaise > payoutLimits.maxPayoutPaise"));
  assert.ok(route.includes('code:"STORE_PAYOUT_LIMIT"'));
  assert.ok(route.includes("WHERE ? <="), "Store payout request must keep the server-side available-balance guard");
  assert.ok(route.includes("UPPER(status) IN ('PENDING','APPROVED','PAID','PROCESSING')"),
    "Existing payout reservations must reduce the next request's available balance");
  assert.ok(route.includes("AND NOT EXISTS("), "A Store must not create a second active payout while one is pending");
  assert.ok(route.includes("STORE_PAYOUT_ALREADY_PENDING"), "Duplicate active payout attempts need an explicit conflict response");
});
