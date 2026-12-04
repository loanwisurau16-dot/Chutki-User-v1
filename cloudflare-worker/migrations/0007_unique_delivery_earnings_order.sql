-- One delivery earning ledger row per order.
-- Existing production data was checked for duplicate order_id values before applying.
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_earnings_order_unique
  ON delivery_earnings(order_id);
