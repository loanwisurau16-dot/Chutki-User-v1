-- Speeds up per-rider delivery ledger existence checks for delivered orders.
CREATE INDEX IF NOT EXISTS idx_delivery_earnings_rider_order
  ON delivery_earnings(rider_id, order_id);
