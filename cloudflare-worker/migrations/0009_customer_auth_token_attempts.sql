-- Add bounded OTP verification attempts for email verification and password reset.
-- Additive only; existing token rows remain valid and start with zero attempts.
-- NOTE: Production D1 already received this exact additive change directly on 2026-12-04.
-- Do not re-run against production; apply this file only to a fresh database missing the column/index.
ALTER TABLE customer_auth_tokens ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_lookup
  ON customer_auth_tokens(user_id, purpose, created_at);
