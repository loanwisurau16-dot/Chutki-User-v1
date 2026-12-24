import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const extract = (start, end) => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing Worker section: ${start}`);
  return source.slice(a, b);
};

test("Rider registration creates a pending-verification account and sends OTP", () => {
  const route = extract("// RIDER REGISTRATION", "// CUSTOMER REGISTRATION");
  assert.ok(route.includes("email_verification_required) VALUES (?,?,?,?,?,'rider','active',1)"));
  assert.ok(route.includes('issueCustomerAuthCode(env, {id,email,name}, "VERIFY_EMAIL")'));
  assert.ok(route.includes("requiresEmailVerification:true"));
  assert.ok(route.includes("verificationEmailSent"));
  assert.ok(!route.includes("makeToken("), "Registration must not create a Rider session before verification");
});

test("Rider login is blocked while email verification is pending", () => {
  const route = extract("// CUSTOMER LOGIN", "// RIDER EMAIL VERIFICATION:");
  assert.ok(route.includes("email_verified_at"));
  assert.ok(route.includes("riderEmailUnverified"));
  assert.ok(route.includes("customerEmailUnverified"));
  assert.ok(route.includes('code:"EMAIL_VERIFICATION_REQUIRED"'));
});

test("Legacy unverified Rider login automatically issues an OTP and respects cooldown", () => {
  const route = extract("// CUSTOMER LOGIN", "// RIDER EMAIL VERIFICATION:");
  const riderBranchStart = route.indexOf("if (riderEmailUnverified)");
  const customerBranchStart = route.indexOf("if (customerEmailUnverified)", riderBranchStart);
  const storeBranchStart = route.indexOf("if (storeEmailUnverified)", customerBranchStart);
  assert.ok(riderBranchStart >= 0 && customerBranchStart > riderBranchStart && storeBranchStart > customerBranchStart);
  const riderBranch = route.slice(riderBranchStart, customerBranchStart);
  const customerBranch = route.slice(customerBranchStart, storeBranchStart);
  assert.ok(riderBranch.includes('issueCustomerAuthCode(env, user, "VERIFY_EMAIL")'));
  assert.ok(riderBranch.includes("verificationEmailSent"));
  assert.ok(riderBranch.includes("verificationRateLimited"));
  assert.ok(riderBranch.includes("A 6-digit code was sent"));
  assert.ok(riderBranch.includes("tap Resend Code"));
  assert.ok(!customerBranch.includes('issueCustomerAuthCode(env, user, "VERIFY_EMAIL")'),
    "Customer login behavior must not be changed by Rider auto-send");
});

test("Rider resend route is role-scoped, rate-limited and supports legacy unverified emails", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/rider/resend-verification"',
    'if (url.pathname === "/api/auth/rider/verify-email"'
  );
  assert.ok(route.includes("role='rider'"));
  assert.ok(route.includes("email_verified_at IS NULL"));
  assert.ok(route.includes("issueCustomerAuthCode(env, account, \"VERIFY_EMAIL\")"));
});

test("Rider OTP verification is expiring, attempt-limited, atomic and returns a Rider JWT", () => {
  const route = extract(
    'if (url.pathname === "/api/auth/rider/verify-email"',
    "// CUSTOMER EMAIL VERIFICATION AND PASSWORD RESET OTP ROUTES"
  );
  assert.ok(route.includes("role='rider'"));
  assert.ok(route.includes("verifyCustomerAuthCode(env, account.id, \"VERIFY_EMAIL\", otp)"));
  assert.ok(route.includes("expires_at>? AND attempts<5"));
  assert.ok(route.includes("env.DB.batch(["));
  assert.ok(route.includes("email_verification_required=0"));
  assert.ok(route.includes("makeToken(verifiedUser, env.JWT_SECRET)"));
  assert.ok(route.includes('role:"rider"'));
});


test("Customer and Rider auth-code emails use the verified Resend sender", () => {
  const sender = extract("async function sendResendEmail", "async function issueCustomerAuthCode");
  assert.ok(sender.includes('env.RESEND_API_KEY'));
  assert.ok(sender.includes('https://api.resend.com/emails'));
  assert.ok(sender.includes('Authorization: "Bearer " + apiKey'));
  assert.ok(sender.includes('from: "Chutki <verify@gossaigaonbazzar.in>"'));
  assert.ok(sender.includes('to: [to]'));
  assert.ok(sender.includes('if (!response.ok)'));
  assert.ok(sender.includes('resend_api_invalid_response'));

  const issuer = extract("async function issueCustomerAuthCode", "async function verifyCustomerAuthCode");
  assert.ok(issuer.includes("sendResendEmail(env, account.email, subject, text)"));
  assert.ok(issuer.includes("provider: \"resend\""));
  assert.ok(!source.includes("sendGmailEmail"));
  assert.ok(!source.includes("smtp.gmail.com"));
});


test("Rider and Store resend errors describe Resend, not retired Gmail SMTP setup", () => {
  assert.ok(!source.includes("Gmail SMTP"));
  assert.ok(!source.includes("smtp_transport_error"));
  assert.ok(source.includes("resend_transport_error"));
  assert.ok(source.includes("Try again later or tap Resend Code."));
});
