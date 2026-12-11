import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");

function riderSyncSection() {
  const start = worker.indexOf('if (url.pathname === "/api/rider/sync" && request.method === "GET")');
  const end = worker.indexOf("// RIDER KYC:", start);
  assert.ok(start >= 0 && end > start, "Rider sync route boundaries must exist");
  return worker.slice(start, end);
}

test("Authenticated Rider sync merges the currently published Admin UPI ID", () => {
  const sync = riderSyncSection();
  assert.ok(sync.includes("json_extract(value_json,'$.upiId')"), "Rider sync must read the Admin-published UPI from publicSettings");
  assert.ok(sync.includes("WHERE path='publicSettings'"), "The UPI source must be the Admin publicSettings projection");
  assert.ok(sync.includes("'__public_admin_upi_id' AS key"), "The public Admin UPI must be isolated from ordinary app_settings");
  assert.ok(sync.includes("const publishedAdminUpiId=String(settings.__public_admin_upi_id||\"\").trim();"), "Rider sync must normalize the published UPI");
  assert.ok(sync.includes("delete settings.__public_admin_upi_id;"), "Internal setting aliases must never be returned to the Rider app");
  assert.ok(sync.includes("if(publishedAdminUpiId) settings.upiId=publishedAdminUpiId;"), "Published Admin UPI must override any stale app_settings value");
});

test("Public Admin settings endpoint explicitly publishes the Admin UPI ID", () => {
  const start = worker.indexOf('if (url.pathname === "/api/public-settings" && request.method === "GET")');
  const end = worker.indexOf("const earningConfig = await getRiderEarningConfig(env);", start);
  assert.ok(start >= 0 && end > start, "Public settings route boundaries must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes('"upiId"'), "Admin UPI must remain on the public settings allowlist");
});
