-- Track each verified Rider COD handover against the delivered Store orders it settles.
-- A partial handover remains on the COD order; payment_status changes to paid only
-- when the aggregate verified allocations cover the full order total.
CREATE TABLE IF NOT EXISTS rider_cod_settlement_allocations (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL REFERENCES rider_cod_settlements(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(settlement_id,order_id)
);

CREATE INDEX IF NOT EXISTS idx_rider_cod_allocations_order
  ON rider_cod_settlement_allocations(order_id);

CREATE INDEX IF NOT EXISTS idx_rider_cod_allocations_settlement
  ON rider_cod_settlement_allocations(settlement_id);
