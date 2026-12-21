import test from "node:test";
import assert from "node:assert/strict";
import { isMaintenanceCustomerAllowed } from "../src/maintenance-access.mjs";

test("allows an exact customer UID present in the private Admin allow-list", () => {
  assert.equal(isMaintenanceCustomerAllowed(["customer-a", "customer-b"], "customer-b"), true);
});

test("trims stored IDs and incoming customer UID but does not use partial matches", () => {
  assert.equal(isMaintenanceCustomerAllowed([" customer-a "], "customer-a"), true);
  assert.equal(isMaintenanceCustomerAllowed(["customer-a"], "customer"), false);
});

test("denies missing, malformed and empty allow-lists", () => {
  assert.equal(isMaintenanceCustomerAllowed(undefined, "customer-a"), false);
  assert.equal(isMaintenanceCustomerAllowed({}, "customer-a"), false);
  assert.equal(isMaintenanceCustomerAllowed([], "customer-a"), false);
  assert.equal(isMaintenanceCustomerAllowed(["customer-a"], " "), false);
});

test("ignores non-string allow-list entries", () => {
  assert.equal(isMaintenanceCustomerAllowed([null, 123, {}, "customer-a"], "customer-a"), true);
  assert.equal(isMaintenanceCustomerAllowed([null, 123, {}], "customer-a"), false);
});
