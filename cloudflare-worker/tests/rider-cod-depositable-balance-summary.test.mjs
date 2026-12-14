import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worker = fs.readFileSync(path.join(root, "src/index.js"), "utf8");

test("Rider sync exposes the same depositable COD balance used by the deposit POST guard", () => {
  const syncStart = worker.indexOf('if (url.pathname === "/api/rider/sync"');
  const syncEnd = worker.indexOf("// RIDER KYC:", syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart, "Rider sync route must exist");
  const sync = worker.slice(syncStart, syncEnd);

  const depositRouteStart = worker.indexOf('if (url.pathname === "/api/rider/cod-settlements"');
  const depositRouteEnd = worker.indexOf("// PHASE 11: RIDER SOS", depositRouteStart);
  assert.ok(depositRouteStart >= 0 && depositRouteEnd > depositRouteStart, "COD deposit route must exist");
  const deposit = worker.slice(depositRouteStart, depositRouteEnd);

  assert.ok(deposit.includes("${riderCodRemainingBalanceSql()}"),
    "Deposit validation must use the shared remaining-COD SQL expression");
  assert.ok(sync.includes("(${riderCodRemainingBalanceSql()}) AS cod_available_for_deposit_paise"),
    "Rider sync must expose that exact remaining-COD SQL expression");
  assert.ok(sync.includes("codAvailableForDepositPaise:Number(financialRow?.cod_available_for_deposit_paise||0)"),
    "Rider sync JSON must return codAvailableForDepositPaise");
  assert.ok(sync.includes(".bind(uid,uid,uid,uid,uid,uid,uid,uid,uid,uid,uid).first()"),
    "The three Rider IDs required by the shared COD balance expression must be bound");
});

test("COD available balance is a server summary value, not a client-side lifetime subtraction", () => {
  const syncStart = worker.indexOf('if (url.pathname === "/api/rider/sync"');
  const syncEnd = worker.indexOf("// RIDER KYC:", syncStart);
  const sync = worker.slice(syncStart, syncEnd);
  assert.ok(sync.includes("codAvailableForDepositPaise"));
  assert.ok(sync.includes("cod_available_for_deposit_paise"));
});
