import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sendAuthEmail, sendBrevoEmail } from "../src/email-transport.mjs";

test("Brevo request uses the verified sender identity and plain-text OTP payload", async () => {
  let captured;
  const result = await sendBrevoEmail(
    { BREVO_API_KEY: "test-api-key", GMAIL_SMTP_USER: "chutki.sender@gmail.com" },
    "customer@example.com",
    "Your Chutki verification code",
    "Your code is 123456",
    async (url, options) => {
      captured = { url, options };
      return { ok: true, status: 201, json: async () => ({ messageId: "<test-message-id>" }) };
    }
  );

  assert.equal(captured.url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers["api-key"], "test-api-key");
  const payload = JSON.parse(captured.options.body);
  assert.deepEqual(payload.sender, { name: "Chutki", email: "chutki.sender@gmail.com" });
  assert.deepEqual(payload.to, [{ email: "customer@example.com" }]);
  assert.equal(payload.textContent, "Your code is 123456");
  assert.equal("htmlContent" in payload, false);
  assert.deepEqual(result, { provider: "brevo", messageId: "<test-message-id>" });
});

test("Brevo sender can be explicitly configured without changing the Gmail fallback", async () => {
  let sender;
  await sendBrevoEmail(
    { BREVO_API_KEY: "test-api-key", BREVO_FROM_EMAIL: "sender@example.net", GMAIL_SMTP_USER: "legacy@gmail.com" },
    "customer@example.com",
    "Subject",
    "Body",
    async (_url, options) => {
      sender = JSON.parse(options.body).sender;
      return { ok: true, status: 201, json: async () => ({ messageId: "id-1" }) };
    }
  );
  assert.deepEqual(sender, { name: "Chutki", email: "sender@example.net" });
});

test("Gmail remains active when no Brevo key is configured", async () => {
  let gmailCalls = 0;
  const result = await sendAuthEmail(
    { GMAIL_SMTP_USER: "chutki.sender@gmail.com" },
    "customer@example.com",
    "Subject",
    "OTP",
    async () => { gmailCalls++; },
    async () => { throw new Error("Brevo must not be called"); }
  );
  assert.equal(gmailCalls, 1);
  assert.deepEqual(result, { provider: "gmail", fallbackReason: "brevo_not_configured" });
});

test("Successful Brevo send does not invoke Gmail fallback", async () => {
  let gmailCalls = 0;
  const result = await sendAuthEmail(
    { BREVO_API_KEY: "test-key" },
    "customer@example.com",
    "Subject",
    "OTP",
    async () => { gmailCalls++; },
    async () => ({ messageId: "brevo-id" })
  );
  assert.equal(gmailCalls, 0);
  assert.deepEqual(result, { provider: "brevo", messageId: "brevo-id" });
});

test("Brevo rejection falls back to Gmail", async () => {
  let gmailCalls = 0;
  const result = await sendAuthEmail(
    { BREVO_API_KEY: "test-key" },
    "customer@example.com",
    "Subject",
    "OTP",
    async () => { gmailCalls++; },
    async () => { const error = new Error("not logged"); error.code = "brevo_http_400"; throw error; }
  );
  assert.equal(gmailCalls, 1);
  assert.deepEqual(result, { provider: "gmail", fallbackReason: "brevo_http_400" });
});

test("If both providers fail, caller receives a generic delivery failure", async () => {
  await assert.rejects(
    sendAuthEmail(
      { BREVO_API_KEY: "test-key" },
      "customer@example.com",
      "Subject",
      "OTP",
      async () => { throw new Error("sensitive Gmail SMTP detail"); },
      async () => { throw new Error("sensitive Brevo API response"); }
    ),
    error => error.message === "email_delivery_failed"
  );
});

test("Email transport failure codes never include API key or provider response body", async () => {
  await assert.rejects(
    sendBrevoEmail(
      { BREVO_API_KEY: "secret-key", GMAIL_SMTP_USER: "chutki.sender@gmail.com" },
      "customer@example.com",
      "Subject",
      "OTP",
      async () => ({ ok: false, status: 401, json: async () => ({ message: "secret-key must not leak" }) })
    ),
    error => error.code === "brevo_http_401" && !error.message.includes("secret-key")
  );
});

test("Worker routes auth OTP through the transport helper without changing D1 OTP guards", () => {
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(source.includes('import { sendAuthEmail } from "./email-transport.mjs";'));
  assert.ok(source.includes("const delivery = await sendAuthEmail("));
  assert.ok(source.includes("() => sendGmailEmail(env, account.email, subject, text)"));
  assert.ok(source.includes("Number(count?.total || 0) >= 5"));
  assert.ok(source.includes("oneMinuteAgo"));
  assert.ok(source.includes("nowMs + 10 * 60 * 1000"));
  assert.ok(source.includes("attempts+1>=5"));
});
