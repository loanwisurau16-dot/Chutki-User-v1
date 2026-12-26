-- Referral anti-abuse signals and first-delivery reward review.
-- Stores only keyed hashes for phone/device/IP; raw identifiers are not retained.
CREATE TABLE IF NOT EXISTS referral_risk_signals (
  id TEXT PRIMARY KEY,
  referred_customer_id TEXT NOT NULL UNIQUE,
  referrer_customer_id TEXT NOT NULL,
  referral_code TEXT NOT NULL,
  email_domain TEXT NOT NULL,
  phone_hash TEXT,
  device_hash TEXT,
  ip_hash TEXT,
  risk_score INTEGER NOT NULL DEFAULT 0,
  reasons_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'clear'
    CHECK (status IN ('clear','pending','approved','rejected','rewarded')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  review_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_referral_risk_signals_status_created
  ON referral_risk_signals(status, created_at);

CREATE INDEX IF NOT EXISTS idx_referral_risk_signals_ip_created
  ON referral_risk_signals(ip_hash, created_at);

CREATE INDEX IF NOT EXISTS idx_referral_risk_signals_device_created
  ON referral_risk_signals(device_hash, created_at);

CREATE INDEX IF NOT EXISTS idx_referral_risk_signals_phone_created
  ON referral_risk_signals(phone_hash, created_at);
