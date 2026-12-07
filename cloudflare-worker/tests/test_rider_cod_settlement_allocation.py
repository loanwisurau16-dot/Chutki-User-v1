import sqlite3
import unittest
import uuid


COD = "(LOWER(COALESCE(payment_status,''))='cod' OR UPPER(COALESCE(payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY'))"
 
REMAINING_COD_SQL = """
SELECT MAX(0,
  COALESCE((
    SELECT SUM(MAX(0,o.total_paise-COALESCE((
      SELECT SUM(a.amount_paise)
      FROM rider_cod_settlement_allocations a
      JOIN rider_cod_settlements settled ON settled.id=a.settlement_id
      WHERE a.order_id=o.id AND LOWER(settled.status) IN ('verified','approved')
    ),0)))
    FROM orders o
    WHERE o.rider_id=? AND LOWER(o.status)='delivered'
      AND (
        LOWER(COALESCE(o.payment_status,''))='cod'
        OR UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
        OR EXISTS(SELECT 1 FROM rider_cod_settlement_allocations linked WHERE linked.order_id=o.id)
      )
  ),0)
  - COALESCE((
    SELECT SUM(MAX(0,c.amount_paise-COALESCE((
      SELECT SUM(a.amount_paise)
      FROM rider_cod_settlement_allocations a
      WHERE a.settlement_id=c.id
    ),0)))
    FROM rider_cod_settlements c
    WHERE c.rider_id=? AND LOWER(c.status) IN ('verified','approved')
  ),0)
  - COALESCE((
    SELECT SUM(amount_paise) FROM rider_cod_settlements
    WHERE rider_id=? AND LOWER(status)='pending'
  ),0)
)
"""

TOTAL_COD_COLLECTED_SQL = """
SELECT COALESCE(SUM(o.total_paise),0)
FROM orders o
WHERE o.rider_id=? AND LOWER(o.status)='delivered'
  AND (
    LOWER(COALESCE(o.payment_status,''))='cod'
    OR UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
    OR EXISTS(SELECT 1 FROM rider_cod_settlement_allocations linked WHERE linked.order_id=o.id)
  )
"""


INSERT_ALLOCATION = """
INSERT INTO rider_cod_settlement_allocations(id,settlement_id,order_id,amount_paise,created_at)
SELECT ?,s.id,o.id,
  MIN(
    MAX(0,o.total_paise-COALESCE((
      SELECT SUM(a.amount_paise) FROM rider_cod_settlement_allocations a
      WHERE a.order_id=o.id
    ),0)),
    MAX(0,s.amount_paise-COALESCE((
      SELECT SUM(a.amount_paise) FROM rider_cod_settlement_allocations a
      WHERE a.settlement_id=s.id
    ),0))
  ),?
FROM orders o
JOIN rider_cod_settlements s ON s.id=?
WHERE o.id=? AND o.rider_id=? AND s.rider_id=? AND LOWER(s.status)='verified'
  AND LOWER(o.status)='delivered' AND """ + COD + """
GROUP BY o.id,s.id
HAVING MIN(
  MAX(0,o.total_paise-COALESCE((
    SELECT SUM(a.amount_paise) FROM rider_cod_settlement_allocations a
    WHERE a.order_id=o.id
  ),0)),
  MAX(0,s.amount_paise-COALESCE((
    SELECT SUM(a.amount_paise) FROM rider_cod_settlement_allocations a
    WHERE a.settlement_id=s.id
  ),0))
)>0
"""

MARK_FULLY_SETTLED = """
UPDATE orders
SET payment_status='paid'
WHERE rider_id=?
  AND LOWER(status)='delivered'
  AND LOWER(COALESCE(payment_status,''))<>'refunded'
  AND """ + COD + """
  AND total_paise<=COALESCE((
    SELECT SUM(all_alloc.amount_paise)
    FROM rider_cod_settlement_allocations all_alloc
    WHERE all_alloc.order_id=orders.id
  ),0)
"""


def remaining_cod_paise(db, rider_id):
    return db.execute(REMAINING_COD_SQL, (rider_id, rider_id, rider_id)).fetchone()[0]


def total_cod_collected_paise(db, rider_id):
    return db.execute(TOTAL_COD_COLLECTED_SQL, (rider_id,)).fetchone()[0]


def create_db():
    db = sqlite3.connect(":memory:")
    db.executescript("""
      PRAGMA foreign_keys=ON;
      CREATE TABLE orders(
        id TEXT PRIMARY KEY,
        rider_id TEXT NOT NULL,
        total_paise INTEGER NOT NULL,
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL,
        payment_method TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE rider_cod_settlements(
        id TEXT PRIMARY KEY,
        rider_id TEXT NOT NULL,
        amount_paise INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE rider_cod_settlement_allocations(
        id TEXT PRIMARY KEY,
        settlement_id TEXT NOT NULL REFERENCES rider_cod_settlements(id),
        order_id TEXT NOT NULL REFERENCES orders(id),
        amount_paise INTEGER NOT NULL CHECK(amount_paise>0),
        created_at TEXT NOT NULL,
        UNIQUE(settlement_id,order_id)
      );
      CREATE TABLE payments(
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        gateway TEXT NOT NULL,
        amount_paise INTEGER NOT NULL
      );
    """)
    return db


def verify_and_allocate(db, settlement_id):
    db.commit()  # Test fixture writes are committed before the settlement transaction.
    try:
        db.execute("BEGIN")
        changed = db.execute(
            "UPDATE rider_cod_settlements SET status='verified' WHERE id=? AND status='pending'",
            (settlement_id,)
        ).rowcount
        if changed != 1:
            raise RuntimeError("settlement changed")
        settlement = db.execute(
            "SELECT rider_id,amount_paise FROM rider_cod_settlements WHERE id=?",
            (settlement_id,)
        ).fetchone()
        rider_id, amount = settlement
        eligible = db.execute(
            "SELECT id FROM orders WHERE rider_id=? AND LOWER(status)='delivered' AND " + COD +
            " AND total_paise>COALESCE((SELECT SUM(a.amount_paise) FROM rider_cod_settlement_allocations a WHERE a.order_id=orders.id),0) ORDER BY created_at,id",
            (rider_id,)
        ).fetchall()
        for (order_id,) in eligible:
            db.execute(
                INSERT_ALLOCATION,
                (str(uuid.uuid4()), "now", settlement_id, order_id, rider_id, rider_id)
            )
        allocated = db.execute(
            "SELECT COALESCE(SUM(amount_paise),0) FROM rider_cod_settlement_allocations WHERE settlement_id=?",
            (settlement_id,)
        ).fetchone()[0]
        if allocated != amount:
            # Mirrors COD_ALLOC_GUARD: any short allocation aborts the entire D1 batch.
            db.execute("INSERT INTO payments(id) VALUES('COD_ALLOC_GUARD')")
        db.execute(MARK_FULLY_SETTLED, (rider_id,))
        db.commit()
        return allocated
    except Exception:
        db.rollback()
        raise


class RiderCodSettlementAllocationTests(unittest.TestCase):
    def test_completed_legacy_cod_settlement_does_not_block_future_cod_deposits(self):
        db = create_db()
        db.execute(
            "INSERT INTO orders VALUES('legacy-cod','rider-1',100000,'delivered','cod','','2026-12-01T10:00:00Z')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('legacy-deposit','rider-1',100000,'pending')"
        )
        self.assertEqual(remaining_cod_paise(db, "rider-1"), 0)

        verify_and_allocate(db, "legacy-deposit")
        self.assertEqual(
            db.execute("SELECT payment_status FROM orders WHERE id='legacy-cod'").fetchone()[0],
            "paid",
        )
        self.assertEqual(remaining_cod_paise(db, "rider-1"), 0)

        db.execute(
            "INSERT INTO orders VALUES('new-cod','rider-1',50000,'delivered','cod','COD','2026-12-02T10:00:00Z')"
        )
        self.assertEqual(remaining_cod_paise(db, "rider-1"), 50000)
        self.assertEqual(total_cod_collected_paise(db, "rider-1"), 150000)

        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('new-pending','rider-1',30000,'pending')"
        )
        self.assertEqual(remaining_cod_paise(db, "rider-1"), 20000)

    def test_refunded_cod_order_never_reenters_store_payable_after_later_cash_handover(self):
        db = create_db()
        db.execute(
            "INSERT INTO orders VALUES('refunded-cod','rider-1',60000,'delivered','refunded','COD','2026-12-01T10:00:00Z')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('partial-before-refund','rider-1',25000,'verified')"
        )
        # Preserve an earlier partial handover allocation, then refund the order.
        db.execute(
            "INSERT INTO rider_cod_settlement_allocations VALUES('alloc-1','partial-before-refund','refunded-cod',25000,'now')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('final-handover','rider-1',35000,'pending')"
        )
        verify_and_allocate(db, "final-handover")
        self.assertEqual(
            db.execute("SELECT SUM(amount_paise) FROM rider_cod_settlement_allocations WHERE order_id='refunded-cod'").fetchone()[0],
            60000,
        )
        self.assertEqual(
            db.execute("SELECT payment_status FROM orders WHERE id='refunded-cod'").fetchone()[0],
            "refunded",
        )

    def test_legacy_verified_settlement_without_order_allocations_is_reserved_once(self):
        db = create_db()
        db.execute(
            "INSERT INTO orders VALUES('legacy-order','rider-1',40000,'delivered','cod','CASH','2026-12-01T10:00:00Z')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('legacy-verified','rider-1',25000,'verified')"
        )
        self.assertEqual(remaining_cod_paise(db, "rider-1"), 15000)

    def test_fifo_allocation_across_orders_and_partial_then_full_order_payment(self):
        db = create_db()
        db.executemany(
            "INSERT INTO orders VALUES(?,?,?,?,?,?,?)",
            [
                ("order-1", "rider-1", 80000, "delivered", "cod", "COD", "2026-12-01T10:00:00Z"),
                ("order-2", "rider-1", 70000, "delivered", "cod", "COD", "2026-12-01T11:00:00Z"),
            ],
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('deposit-1','rider-1',110000,'pending')"
        )
        allocated = verify_and_allocate(db, "deposit-1")
        self.assertEqual(allocated, 110000)
        self.assertEqual(
            db.execute("SELECT order_id,amount_paise FROM rider_cod_settlement_allocations WHERE settlement_id='deposit-1' ORDER BY order_id").fetchall(),
            [("order-1", 80000), ("order-2", 30000)],
        )
        self.assertEqual(
            db.execute("SELECT id,payment_status FROM orders ORDER BY id").fetchall(),
            [("order-1", "paid"), ("order-2", "cod")],
        )

        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('deposit-2','rider-1',40000,'pending')"
        )
        allocated = verify_and_allocate(db, "deposit-2")
        self.assertEqual(allocated, 40000)
        self.assertEqual(
            db.execute("SELECT payment_status FROM orders WHERE id='order-2'").fetchone()[0],
            "paid",
        )
        self.assertEqual(
            db.execute("SELECT SUM(amount_paise) FROM rider_cod_settlement_allocations WHERE order_id='order-2'").fetchone()[0],
            70000,
        )

    def test_excess_settlement_rolls_back_status_and_allocations(self):
        db = create_db()
        db.execute(
            "INSERT INTO orders VALUES('order-1','rider-1',50000,'delivered','cod','COD','2026-12-01T10:00:00Z')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('deposit-too-large','rider-1',60000,'pending')"
        )
        with self.assertRaises(sqlite3.IntegrityError):
            verify_and_allocate(db, "deposit-too-large")
        self.assertEqual(
            db.execute("SELECT status FROM rider_cod_settlements WHERE id='deposit-too-large'").fetchone()[0],
            "pending",
        )
        self.assertEqual(
            db.execute("SELECT COUNT(*) FROM rider_cod_settlement_allocations").fetchone()[0],
            0,
        )
        self.assertEqual(
            db.execute("SELECT payment_status FROM orders WHERE id='order-1'").fetchone()[0],
            "cod",
        )

    def test_unknown_blank_payment_method_is_not_treated_as_cod(self):
        db = create_db()
        db.execute(
            "INSERT INTO orders VALUES('legacy','rider-1',22000,'delivered','pending','','2026-12-01T10:00:00Z')"
        )
        db.execute(
            "INSERT INTO rider_cod_settlements VALUES('deposit','rider-1',1000,'pending')"
        )
        with self.assertRaises(sqlite3.IntegrityError):
            verify_and_allocate(db, "deposit")
        self.assertEqual(
            db.execute("SELECT payment_status FROM orders WHERE id='legacy'").fetchone()[0],
            "pending",
        )


if __name__ == "__main__":
    unittest.main()
