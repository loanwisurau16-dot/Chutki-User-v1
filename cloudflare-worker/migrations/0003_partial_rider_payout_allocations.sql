-- Additive table for partial Rider payout allocations. Legacy full-row records remain compatible.
CREATE TABLE IF NOT EXISTS rider_payout_allocation_parts (
  id TEXT PRIMARY KEY,
  payout_request_id TEXT NOT NULL REFERENCES rider_payout_requests(id) ON DELETE RESTRICT,
  earning_id TEXT NOT NULL REFERENCES delivery_earnings(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(payout_request_id,earning_id)
);
CREATE INDEX IF NOT EXISTS idx_rider_payout_allocation_parts_earning ON rider_payout_allocation_parts(earning_id);
CREATE INDEX IF NOT EXISTS idx_rider_payout_allocation_parts_request ON rider_payout_allocation_parts(payout_request_id);
