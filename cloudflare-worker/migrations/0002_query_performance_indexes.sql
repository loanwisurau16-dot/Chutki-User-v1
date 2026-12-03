-- D1 query-performance indexes (safe, additive, idempotent).
-- Applied to the shared production D1 database on 2026-12-03.
-- These indexes support the hot paths used by Customer, Store, Rider and Admin.
CREATE INDEX IF NOT EXISTS idx_order_items_order_product
  ON order_items(order_id, product_id);

CREATE INDEX IF NOT EXISTS idx_orders_created_desc
  ON orders(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_order_location_order_created
  ON rider_order_location_history(order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_products_store_sellable_name
  ON products(store_id, active, available, admin_approved, name);

CREATE INDEX IF NOT EXISTS idx_stores_public_listing
  ON stores(name)
  WHERE approved=1 AND suspended=0;

CREATE INDEX IF NOT EXISTS idx_orders_store_created_desc
  ON orders(store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_rider_created_desc
  ON orders(rider_id, created_at DESC);
