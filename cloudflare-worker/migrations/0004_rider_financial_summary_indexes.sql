-- Supporting indexes for Rider lifetime finance aggregates.
-- Additive and idempotent; no rows or existing business data are modified.
CREATE INDEX IF NOT EXISTS idx_delivery_earnings_rider_status_amount
  ON delivery_earnings(rider_id, status, amount_paise);

CREATE INDEX IF NOT EXISTS idx_rider_payout_allocations_earning
  ON rider_payout_allocations(earning_id);
