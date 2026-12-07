import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const migration = fs.readFileSync(path.resolve(here, "../migrations/0014_unique_active_gateway_attempt.sql"), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = worker.indexOf(startMarker);
  const end = worker.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "Missing Worker boundary: " + startMarker);
  return worker.slice(start, end);
}

test("D1 prevents concurrent active Paytm and FamGateway attempts on the same primary order", () => {
  assert.ok(migration.includes("CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_active_gateway_attempt"));
  assert.ok(migration.includes("ON payments(UPPER(gateway),order_id)"));
  assert.ok(migration.includes("UPPER(gateway) IN ('PAYTM','FAMGATEWAY')"));
  assert.ok(migration.includes("LOWER(status) IN ('initiating','initiated','pending')"));
});

test("Paytm reserves a local attempt before contacting gateway and handles concurrent duplicate attempts", () => {
  const route = sliceBetween("async function createPaytmTransaction", "function getFamGatewayApiKey");
  const insert = route.indexOf("INSERT INTO payments(id,order_id,gateway,gateway_payment_id,amount_paise,status,created_at)");
  const gateway = route.indexOf("await paytmApiRequest");
  assert.ok(insert >= 0 && gateway > insert, "Paytm attempt must be reserved before upstream initiation");
  assert.ok(route.includes("status IN ('initiating','initiated','pending')"));
  assert.ok(route.includes("PAYTM_ATTEMPT_PENDING"));
  assert.ok(route.includes("idx_payments_one_active_gateway_attempt") === false,
    "Runtime should rely on the database index, not hard-coded index names");
  assert.ok(route.includes("PAYMENT_ATTEMPT_REVIEW"), "Amount mismatch must require Admin reconciliation before retry");
  assert.ok(route.includes("PAYMENT_GROUP_INCONSISTENT"), "Partially settled checkout groups must not be charged again");
  assert.ok(route.includes("PAYTM_INIT_GROUP_GUARD"), "Every child order must enter the same pending payment attempt");
  assert.ok(route.includes("PAYTM_ORDER_CHANGED"), "A checkout state change must roll back the local reservation");
  assert.ok(route.includes("payment_status='failed'"), "Failed initiation must clear the visible pending payment state");
});

test("FamGateway reserves before upstream creation and reuses or blocks the same attempt", () => {
  const route = sliceBetween("async function createFamGatewayTransaction", "async function buildFamGatewayCashbackStatements");
  const reserve = route.indexOf("INSERT INTO payments(id,order_id,gateway,amount_paise,status,created_at)");
  const upstream = route.indexOf('await famGatewayApiRequest(env,"/api/create-order"');
  assert.ok(reserve >= 0 && upstream > reserve, "FamGateway must save its unique local reservation before upstream session creation");
  assert.ok(route.includes("status IN ('initiating','pending','initiated')"));
  assert.ok(route.includes("FAMGATEWAY_ATTEMPT_STARTING"), "A second request must not start while first reservation has no gateway id yet");
  assert.ok(route.includes("FAMGATEWAY_ATTEMPT_PENDING"), "An existing gateway session must be resumed or checked, not duplicated");
  assert.ok(route.includes("PAYMENT_ATTEMPT_REVIEW"), "Amount/UTR dispute must block a new FamGateway charge");
  assert.ok(route.includes("UPDATE payments SET gateway_payment_id=?,amount_paise=?,status='pending' WHERE id=? AND status='initiating'"),
    "FamGateway must complete the reserved payment row rather than insert a second attempt");
  assert.ok(route.includes("FAMGATEWAY_GROUP_GUARD"), "All checkout child orders must be updated as one payment group");
  assert.ok(route.includes("FAMGATEWAY_ORDER_CHANGED"));
});

test("Gateway success preserves refunded orders and verifies every checkout child atomically", () => {
  const paytm = sliceBetween("async function syncPaytmPayment", "async function createPaytmTransaction");
  const fam = sliceBetween("async function syncFamGatewayPayment", "async function verifyFamGatewayWebhookSignature");
  for (const [name, route, guard] of [
    ["Paytm", paytm, "PAYTM_VERIFY_GUARD"],
    ["FamGateway", fam, "FAMGATEWAY_VERIFY_GUARD"]
  ]) {
    assert.ok(route.includes("LOWER(COALESCE(payment_status,'')) NOT IN ('verified','refunded')"),
      name + " must not overwrite a customer refund state");
    assert.ok(route.includes("LOWER(COALESCE(payment_status,'')) IN ('verified','refunded')"),
      name + " must verify the whole group or roll back");
    assert.ok(route.includes(guard), name + " must roll back if any child order is missing");
  }
  assert.ok(paytm.includes("status NOT IN ('success','amount_mismatch','utr_conflict')"));
  assert.ok(fam.includes("status NOT IN ('success','amount_mismatch','utr_conflict')"));
});
