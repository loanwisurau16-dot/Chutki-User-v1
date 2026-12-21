/**
 * Private Customer App maintenance access.
 * The Admin-only UID list is never projected to the Customer App.
 */
export function isMaintenanceCustomerAllowed(allowedCustomerIds, customerId) {
  const uid = String(customerId ?? "").trim();
  if (!uid || !Array.isArray(allowedCustomerIds)) return false;

  return allowedCustomerIds.some((value) => (
    typeof value === "string" && value.trim() === uid
  ));
}
