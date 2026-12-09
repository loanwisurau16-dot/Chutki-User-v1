-- Customer fast Orders endpoint filters by the authenticated customer and sorts newest first.
-- This additive, idempotent index avoids scanning other customers' orders on every refresh.
CREATE INDEX IF NOT EXISTS idx_orders_customer_created_desc
  ON orders(customer_id, created_at DESC);
