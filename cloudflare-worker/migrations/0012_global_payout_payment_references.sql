-- A single normalized payment reference must never settle two Store/Rider payouts.
-- The shared ledger spans both payout tables; the backfill is safe to re-run.
CREATE TABLE IF NOT EXISTS payout_payment_references (
  reference_norm TEXT PRIMARY KEY,
  payout_kind TEXT NOT NULL CHECK (payout_kind IN ('store','rider')),
  payout_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(payout_kind, payout_id)
);

INSERT OR IGNORE INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
SELECT lower(trim(payment_reference)), 'store', id, COALESCE(paid_at,updated_at,created_at)
FROM store_payouts
WHERE UPPER(status)='PAID' AND trim(COALESCE(payment_reference,''))<>'';

INSERT OR IGNORE INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
SELECT lower(trim(payment_reference)), 'rider', id, COALESCE(paid_at,updated_at,created_at)
FROM rider_payout_requests
WHERE lower(status)='paid' AND trim(COALESCE(payment_reference,''))<>'';
