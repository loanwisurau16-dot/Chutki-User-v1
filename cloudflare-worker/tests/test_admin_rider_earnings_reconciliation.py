import sqlite3
import unittest
import uuid


class RiderEarningsReconciliationTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript("""
            PRAGMA foreign_keys = ON;
            CREATE TABLE users(id TEXT PRIMARY KEY, role TEXT NOT NULL, email TEXT);
            CREATE TABLE orders(
              id TEXT PRIMARY KEY, rider_id TEXT, status TEXT NOT NULL,
              rider_earning_paise INTEGER, updated_at TEXT
            );
            CREATE TABLE order_events(
              id TEXT PRIMARY KEY, order_id TEXT NOT NULL, actor_id TEXT,
              old_status TEXT, new_status TEXT NOT NULL, note TEXT, created_at TEXT
            );
            CREATE TABLE delivery_earnings(
              id TEXT PRIMARY KEY, rider_id TEXT NOT NULL, order_id TEXT NOT NULL,
              amount_paise INTEGER NOT NULL, status TEXT DEFAULT 'pending',
              created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX idx_delivery_earnings_order_unique
              ON delivery_earnings(order_id);
            CREATE TABLE payments(
              id TEXT PRIMARY KEY, order_id TEXT NOT NULL, gateway TEXT NOT NULL,
              amount_paise INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
            );
            CREATE TABLE admin_audit_logs(
              id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, actor_email TEXT NOT NULL,
              action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
              details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
            );
            INSERT INTO users(id,role,email) VALUES
              ('rider-1','rider','rider@example.test'),
              ('admin-1','admin','admin@example.test');
            INSERT INTO orders(id,rider_id,status,rider_earning_paise,updated_at)
              VALUES('order-1','rider-1','delivered',NULL,'2026-11-29T12:00:00Z');
            INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
              VALUES('event-1','order-1','rider-1','picked_up','delivered',
                'Rider marked order delivered','2026-11-29T12:00:00Z');
        """)

    def tearDown(self):
        self.db.close()

    def reconcile(self, order_id, amount_paise, reason):
        earning_id = str(uuid.uuid4())
        now = "2026-12-04T12:00:00Z"
        note = (
            "Admin reconciled missing Rider earnings ledger; "
            f"amount_paise={amount_paise}; reason={reason}"
        )
        statements = [
            ("""
              INSERT INTO delivery_earnings(id,rider_id,order_id,amount_paise,status,created_at)
              SELECT ?,o.rider_id,o.id,?,'pending',?
              FROM orders o
              WHERE o.id=? AND lower(o.status)='delivered'
                AND o.rider_id IS NOT NULL AND o.rider_id<>''
                AND (o.rider_earning_paise IS NULL OR o.rider_earning_paise=0 OR o.rider_earning_paise=?)
                AND NOT EXISTS(SELECT 1 FROM delivery_earnings de WHERE de.order_id=o.id)
                AND EXISTS(
                  SELECT 1 FROM order_events oe
                  JOIN users actor ON actor.id=oe.actor_id
                  WHERE oe.order_id=o.id AND lower(actor.role)='rider'
                    AND lower(oe.old_status)='picked_up' AND lower(oe.new_status)='delivered'
                )
            """, (earning_id, amount_paise, now, order_id, amount_paise)),
            ("""
              INSERT INTO payments(id,order_id,gateway,amount_paise,status)
              SELECT 'RIDER_EARNING_RECONCILE_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1
            """, ()),
            ("""
              UPDATE orders SET rider_earning_paise=?,updated_at=?
              WHERE id=? AND lower(status)='delivered'
                AND EXISTS(SELECT 1 FROM delivery_earnings WHERE id=? AND order_id=?)
            """, (amount_paise, now, order_id, earning_id, order_id)),
            ("""
              INSERT INTO payments(id,order_id,gateway,amount_paise,status)
              SELECT 'RIDER_EARNING_RECONCILE_UPDATE_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1
            """, ()),
            ("""
              INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
              VALUES(?,?,'admin-1','delivered','delivered',?,?)
            """, (str(uuid.uuid4()), order_id, note, now)),
            ("""
              INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at)
              VALUES(?,'admin-1','admin@example.test','RIDER_EARNINGS_RECONCILED','order',?,?,?)
            """, (str(uuid.uuid4()), order_id, '{"amount_paise":2000,"reason":"verified paper payout log"}', now)),
        ]
        try:
            with self.db:
                for sql, params in statements:
                    self.db.execute(sql, params)
        except sqlite3.IntegrityError:
            return False
        return True

    def test_reconciliation_credits_exact_manual_amount_once_and_audits(self):
        self.assertTrue(self.reconcile("order-1", 2000, "Verified paper payout log"))
        earning = self.db.execute(
            "SELECT rider_id,amount_paise,status FROM delivery_earnings WHERE order_id='order-1'"
        ).fetchone()
        self.assertEqual(("rider-1", 2000, "pending"), earning)
        saved = self.db.execute(
            "SELECT rider_earning_paise FROM orders WHERE id='order-1'"
        ).fetchone()[0]
        self.assertEqual(2000, saved)
        event_count = self.db.execute(
            "SELECT COUNT(*) FROM order_events WHERE order_id='order-1' AND note LIKE 'Admin reconciled%'"
        ).fetchone()[0]
        audit_count = self.db.execute(
            "SELECT COUNT(*) FROM admin_audit_logs WHERE action='RIDER_EARNINGS_RECONCILED'"
        ).fetchone()[0]
        self.assertEqual(1, event_count)
        self.assertEqual(1, audit_count)
        self.assertFalse(self.reconcile("order-1", 2000, "Duplicate attempt"))
        self.assertEqual(1, self.db.execute(
            "SELECT COUNT(*) FROM delivery_earnings WHERE order_id='order-1'"
        ).fetchone()[0])

    def test_order_without_rider_delivery_event_is_not_credited(self):
        self.db.execute("DELETE FROM order_events WHERE order_id='order-1'")
        self.assertFalse(self.reconcile("order-1", 2000, "No rider event"))
        self.assertEqual(0, self.db.execute(
            "SELECT COUNT(*) FROM delivery_earnings WHERE order_id='order-1'"
        ).fetchone()[0])
        self.assertIsNone(self.db.execute(
            "SELECT rider_earning_paise FROM orders WHERE id='order-1'"
        ).fetchone()[0])

    def test_existing_saved_earning_must_match_admin_amount(self):
        self.db.execute(
            "UPDATE orders SET rider_earning_paise=2500 WHERE id='order-1'"
        )
        self.assertFalse(self.reconcile("order-1", 2000, "Mismatch saved amount"))
        self.assertTrue(self.reconcile("order-1", 2500, "Verified saved amount"))
        self.assertEqual(2500, self.db.execute(
            "SELECT amount_paise FROM delivery_earnings WHERE order_id='order-1'"
        ).fetchone()[0])

    def test_unique_order_index_blocks_duplicate_delivery_ledger_rows(self):
        self.assertTrue(self.reconcile("order-1", 2000, "Verified payout record"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO delivery_earnings(id,rider_id,order_id,amount_paise,status) "
                "VALUES('duplicate','rider-1','order-1',2000,'pending')"
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
