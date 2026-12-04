-- Enforce a single Rider COD settlement per payment reference.
-- NULL/empty legacy references remain allowed; the index is additive and idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS idx_rider_cod_settlements_reference_unique
  ON rider_cod_settlements(payment_reference)
  WHERE payment_reference IS NOT NULL AND payment_reference <> '';
