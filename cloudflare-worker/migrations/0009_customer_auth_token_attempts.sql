-- Add bounded OTP verification attempts for email verification and password reset.
-- Additive only; existing token rows remain valid and start with zero attempts.
ALTER TABLE customer_auth_tokens ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_lookup
  ON customer_auth_tokens(user_id, purpose, created_at);