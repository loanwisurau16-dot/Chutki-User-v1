import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

test("email verification never credits referral bonuses", () => {
  const start = worker.indexOf('url.pathname === "/api/auth/verify-email"');
  const end = worker.indexOf('url.pathname === "/api/auth/reset-password"', start);
  assert.ok(start >= 0 && end > start, "Email verification route must exist");
  const route = worker.slice(start, end);
  assert.ok(!route.includes("applyDeliveredCustomerReferral"), "Email verification must not pay referral bonuses");
  assert.ok(!route.includes("applyVerifiedCustomerReferral"), "Legacy immediate referral credit must be removed");
});

test("referral reward helper requires the first fully delivered, eligible checkout group", () => {
  const start = worker.indexOf("async function applyDeliveredCustomerReferral");
  const end = worker.indexOf("const ACCESS_TOKEN_TTL_SECONDS", start);
  assert.ok(start >= 0 && end > start, "Delivered-referral reward helper must exist");
  const helper = worker.slice(start, end);
  for (const token of [
    "referral_risk_signals",
    "![\"clear\", \"approved\"].includes(String(riskSignal.status || \"\").toLowerCase())",
    "LOWER(status)='delivered'",
    "'cod','verified','paid','completed'",
    "FIRST_DELIVERED_PAID_CHECKOUT",
    "Re-screen pre-migration referrals too",
    "normalizeIndianPhone(profile.phone)",
    "isDisposableEmailDomain(profile.email, blocklist.domains)",
    "INSERT OR IGNORE INTO admin_documents",
    "referralPending',false"
  ]) assert.ok(helper.includes(token), "Missing referral reward safeguard: "+token);
});

test("customer registration records disposable-domain, phone, device and IP risk signals", () => {
  const start = worker.indexOf('url.pathname === "/api/auth/register"');
  const end = worker.indexOf("// CUSTOMER LOGIN", start);
  assert.ok(start >= 0 && end > start, "Customer registration route must exist");
  const route = worker.slice(start, end);
  for (const token of [
    "normalizeIndianPhone(body.phone)",
    "loadDisposableEmailDomainList()",
    "isDisposableEmailDomain(emailDomain,blocklist.domains)",
    "phoneAlreadyUsed:Boolean(existingPhone)",
    "deviceHash",
    "ipHash",
    "referral_risk_signals",
    "referralMessage"
  ]) assert.ok(route.includes(token), "Missing signup anti-abuse safeguard: "+token);
});

test("the delivery endpoint invokes referral qualification only after its atomic delivery batch", () => {
  const start = worker.indexOf('url.pathname==="/api/rider/complete-orders"');
  const end = worker.indexOf("// RIDER: ORDER LIVE LOCATION UPDATE", start);
  assert.ok(start >= 0 && end > start, "Rider delivery completion route must exist");
  const route = worker.slice(start, end);
  const batch = route.indexOf("await env.DB.batch(statements)");
  const reward = route.indexOf("applyDeliveredCustomerReferral", batch);
  assert.ok(batch >= 0 && reward > batch, "Referral reward check must run after successful delivery commit");
  assert.ok(route.includes("o.customer_id") && route.includes("customerId"), "Delivery must identify the customer receiving the referral qualification");
});

test("Admin has an authenticated referral risk queue and review decision endpoint", () => {
  const list = worker.indexOf('url.pathname === "/api/admin/referral-risk"');
  const review = worker.indexOf('url.pathname === "/api/admin/referral-risk/review"');
  const orders = worker.indexOf('// ADMIN: LIST ORDERS (read-only)', list);
  assert.ok(list >= 0 && review > list && orders > review, "Admin referral review endpoints must be registered");
  const block = worker.slice(list, orders);
  assert.ok(block.includes('checkRole(authResult.user, ["admin"])'), "Referral risk endpoints must be Admin-only");
  assert.ok(block.includes('["approve","reject"].includes(decision)'), "Admin must accept only approve or reject decisions");
  assert.ok(block.includes('decision==="approve"'), "Admin approval path must be present");
  assert.ok(block.includes('decision==="reject"') || block.includes('decision==="approve"?'), "Admin rejection path must be present");
});
