-- Speeds up per-checkout child-order counts used by Rider earning reconciliation.
-- Additive and idempotent; no existing order or financial rows are modified.
CREATE INDEX IF NOT EXISTS idx_orders_customer_batch_group
  ON orders(customer_id, batch_group_id);
