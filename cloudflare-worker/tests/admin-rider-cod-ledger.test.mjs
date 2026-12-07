import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.resolve(here, "../src/index.js"), "utf8");
const start = worker.indexOf('if (url.pathname === "/api/admin/riders"');
const end = worker.indexOf("// ADMIN: RIDER KYC REVIEW QUEUE", start);
assert.ok(start >= 0 && end > start, "Admin Rider list route is missing");
const route = worker.slice(start, end);

test("Admin Rider list returns lifetime COD collected, verified and pending settlement totals from D1", () => {
  for (const token of [
    "AS cod_collected_paise",
    "AS cod_settled_paise",
    "AS cod_pending_paise",
    "LOWER(o.status)='delivered'",
    "NOT IN ('UPI','WALLET')",
    "LOWER(c.status) IN ('verified','approved')",
    "LOWER(c.status)='pending'"
  ]) assert.ok(route.includes(token), "Missing authoritative COD aggregate: " + token);
  assert.ok(!route.includes("LIMIT 100"), "Lifetime COD aggregate must not be capped to the latest order page");
});
