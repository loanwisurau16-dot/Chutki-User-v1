import test from "node:test";
import assert from "node:assert/strict";
import {
  generatePaytmSignature,
  verifyPaytmSignature,
  verifyPaytmCallback,
} from "../src/paytm-checksum.mjs";

const merchantKey = "1234567890123456";

test("Paytm JSON API signature verifies only the exact signed request body", async () => {
  const body = JSON.stringify({
    requestType: "Payment",
    mid: "TESTMID",
    websiteName: "WEBSTAGING",
    orderId: "CHUTKI_TEST_001",
    txnAmount: { value: "10.00", currency: "INR" },
    userInfo: { custId: "customer-1" },
  });
  const signature = await generatePaytmSignature(body, merchantKey);
  assert.equal(await verifyPaytmSignature(body, merchantKey, signature), true);
  assert.equal(await verifyPaytmSignature(body + " ", merchantKey, signature), false);
});

test("Paytm callback checksum uses sorted form fields and excludes CHECKSUMHASH", async () => {
  const fields = {
    ORDERID: "CHUTKI_TEST_002",
    MID: "TESTMID",
    TXNAMOUNT: "10.00",
    STATUS: "TXN_SUCCESS",
    TXNID: "TEST_TXN",
  };
  const signature = await generatePaytmSignature(fields, merchantKey);
  assert.equal(await verifyPaytmCallback({ ...fields, CHECKSUMHASH: signature }, merchantKey), true);
  assert.equal(
    await verifyPaytmCallback({ ...fields, STATUS: "TXN_FAILURE", CHECKSUMHASH: signature }, merchantKey),
    false
  );
});

test("Paytm checksum rejects malformed merchant keys and corrupted signatures", async () => {
  await assert.rejects(() => generatePaytmSignature("body", "short"));
  assert.equal(await verifyPaytmSignature("body", merchantKey, "not-base64"), false);
});
