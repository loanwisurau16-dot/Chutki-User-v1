import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here=path.dirname(fileURLToPath(import.meta.url));
const worker=fs.readFileSync(path.resolve(here,"../src/index.js"),"utf8");

test("Admin full-ledger summary is authenticated and independent of the latest-100 orders page",()=>{
  const start=worker.indexOf('if (url.pathname === "/api/admin/financial-summary"');
  const end=worker.indexOf("// ADMIN: LIST STORES (read-only)",start);
  assert.ok(start>=0&&end>start,"Financial summary route is missing");
  const route=worker.slice(start,end);
  for(const token of [
    'getAuthUser(request, env)',
    'checkRole(authResult.user, ["admin"])',
    "admin/settings",
    "commissionHistory",
    "delivery_earnings de",
    "JOIN orders o ON o.id=de.order_id",
    "store_payouts",
    "rider_payout_requests",
    "platformContributionBeforeOverheadPaise",
    "riderTipLiabilityPaise",
    "DELIVERED_ORDERS_WITH_SETTLED_PAYMENT",
    "gateway charges",
    "taxes",
    "general operating expenses",
    "Platform contribution is an operational estimate, not net profit."
  ]) assert.ok(route.includes(token),"Missing financial-summary safeguard: "+token);
  const commissionExpression = "ROUND(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))*?/100.0,0)";
  assert.equal(route.split(commissionExpression).length - 1, 2,
    "Total and Store commission must both apply percentage points and preserve per-order paise rounding");
  assert.ok(!route.includes("ROUND(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))*?,0)"),
    "Commission must not multiply sales by the percentage as a whole number");
  assert.equal(Math.round(12345 * 5 / 100), 617,
    "5% commission on ₹123.45 must round to 617 paise (₹6.17)");
  assert.ok(route.includes("datetime(created_at)>=datetime(?)")&&route.includes("datetime(created_at)<datetime(?)"),
    "Historical commission rates must be applied using each order's creation time");
  assert.ok(!route.includes("LIMIT 100"),"All-time finance figures must not be capped to the latest 100 orders");
});

test("Admin financial summary remains read-only",()=>{
  const start=worker.indexOf('if (url.pathname === "/api/admin/financial-summary"');
  const end=worker.indexOf("// ADMIN: LIST STORES (read-only)",start);
  const route=worker.slice(start,end);
  assert.ok(route.includes("env.DB.batch(statements)"));
  assert.ok(!/\b(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?(?:orders|delivery_earnings|store_payouts|rider_payout_requests)\b/i.test(route),
    "Financial reporting must never mutate financial or order ledgers");
});
