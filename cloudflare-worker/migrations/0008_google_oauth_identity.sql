-- Google OAuth identity link. Additive only: preserves all existing users and credentials.
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub_unique
  ON users(google_sub)
  WHERE google_sub IS NOT NULL AND google_sub <> '';
