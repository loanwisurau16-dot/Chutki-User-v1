import test from "node:test";
import assert from "node:assert/strict";
import {
  assessReferralRisk,
  isDisposableEmailDomain,
  isEligibleReferralPaymentStatus,
  normalizeEmailDomain,
  normalizeIndianPhone,
  parseDisposableEmailDomains
} from "../src/referral-abuse.mjs";

test("email domains are normalized and validated", () => {
  assert.equal(normalizeEmailDomain(" USER@Example.COM "), "example.com");
  assert.equal(normalizeEmailDomain("sub.mailinator.com"), "sub.mailinator.com");
  assert.equal(normalizeEmailDomain("not-an-email"), "");
  assert.equal(normalizeEmailDomain("user@bad domain.com"), "");
});

test("disposable list parser ignores comments and invalid entries", () => {
  const domains = parseDisposableEmailDomains("# feed\nMailinator.com\nnot-a-domain\nyopmail.com\n");
  assert.equal(domains.size, 2);
  assert.ok(domains.has("mailinator.com"));
  assert.ok(domains.has("yopmail.com"));
});

test("disposable domains include subdomains but do not match unrelated suffixes", () => {
  const domains = parseDisposableEmailDomains("mailinator.com\nyopmail.com");
  assert.equal(isDisposableEmailDomain("person@mailinator.com", domains), true);
  assert.equal(isDisposableEmailDomain("sub.mailinator.com", domains), true);
  assert.equal(isDisposableEmailDomain("person@notmailinator.com", domains), false);
  assert.equal(isDisposableEmailDomain("person@gmail.com", domains), false);
});

test("Indian phone number normalization accepts common input formats", () => {
  assert.equal(normalizeIndianPhone("9876543210"), "9876543210");
  assert.equal(normalizeIndianPhone("+91 98765 43210"), "9876543210");
  assert.equal(normalizeIndianPhone("09876543210"), "9876543210");
  assert.equal(normalizeIndianPhone("1234567890"), "");
  assert.equal(normalizeIndianPhone("98765432"), "");
});

test("disposable email referral is rejected while account signup can continue", () => {
  const result = assessReferralRisk({ disposableEmail: true, blocklistAvailable: true });
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("DISPOSABLE_EMAIL_DOMAIN"));
  assert.equal(result.score, 100);
});

test("reused phone and device require manual review", () => {
  const result = assessReferralRisk({ phoneAlreadyUsed: true, deviceAlreadyUsed: true });
  assert.equal(result.status, "pending");
  assert.ok(result.reasons.includes("PHONE_ALREADY_USED"));
  assert.ok(result.reasons.includes("DEVICE_ALREADY_USED"));
});

test("many referrals from one IP require manual review", () => {
  const result = assessReferralRisk({ recentIpReferralCount: 4 });
  assert.equal(result.status, "pending");
  assert.ok(result.reasons.includes("IP_REFERRAL_BURST"));
});

test("unavailable disposable feed fails safely for referral rewards", () => {
  const result = assessReferralRisk({ blocklistAvailable: false });
  assert.equal(result.status, "pending");
  assert.ok(result.reasons.includes("DISPOSABLE_BLOCKLIST_UNAVAILABLE"));
});

test("clean referral signup is eligible for automatic post-delivery reward", () => {
  const result = assessReferralRisk({
    blocklistAvailable: true,
    phoneAlreadyUsed: false,
    deviceAlreadyUsed: false,
    recentIpReferralCount: 0
  });
  assert.equal(result.status, "clear");
  assert.equal(result.score, 0);
  assert.deepEqual(result.reasons, []);
});

test("only delivered COD and confirmed paid statuses qualify for referral payment", () => {
  for (const status of ["cod", "verified", "paid", "completed", "COD", "Verified"]) {
    assert.equal(isEligibleReferralPaymentStatus(status), true);
  }
  for (const status of ["pending", "failed", "refunded", "cancelled", ""]) {
    assert.equal(isEligibleReferralPaymentStatus(status), false);
  }
});
