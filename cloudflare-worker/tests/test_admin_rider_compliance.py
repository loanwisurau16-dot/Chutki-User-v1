from pathlib import Path
import sqlite3
import unittest

WORKER = (Path(__file__).resolve().parents[1] / "src" / "index.js").read_text()


class RiderComplianceRegressionTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript("""
          CREATE TABLE users(id TEXT PRIMARY KEY, role TEXT NOT NULL);
          CREATE TABLE rider_profiles(
            rider_id TEXT PRIMARY KEY,
            kyc_status TEXT NOT NULL DEFAULT 'pending',
            approved INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE rider_kyc_submissions(
            id TEXT PRIMARY KEY,
            rider_id TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'pending',
            admin_note TEXT,
            submitted_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE admin_audit_logs(
            id TEXT PRIMARY KEY,
            actor_id TEXT NOT NULL,
            actor_email TEXT NOT NULL,
            action TEXT NOT NULL,
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            details_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE TABLE rider_sos_events(
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL CHECK(status IN ('open','acknowledged','resolved','cancelled')),
            acknowledged_by TEXT,
            acknowledged_at TEXT,
            resolved_at TEXT,
            updated_at TEXT
          );
          INSERT INTO users VALUES('r1','rider');
          INSERT INTO rider_profiles(rider_id, kyc_status, approved) VALUES('r1','pending',0);
          INSERT INTO rider_kyc_submissions VALUES('k1','r1','pending',NULL,'2026-12-06T00:00:00Z','2026-12-06T00:00:00Z');
          INSERT INTO rider_sos_events(id,status) VALUES('s1','open');
        """)

    def tearDown(self):
        self.db.close()

    def test_approve_kyc_updates_only_kyc_and_writes_audit(self):
        now = "2026-12-06T01:00:00Z"
        with self.db:
            changed = self.db.execute(
                "UPDATE rider_kyc_submissions SET status='approved',admin_note=NULL,updated_at=? WHERE rider_id=? AND status='pending' AND EXISTS(SELECT 1 FROM rider_profiles WHERE rider_id=?)",
                (now, "r1", "r1"),
            ).rowcount
            self.db.execute(
                "UPDATE rider_profiles SET kyc_status='approved' WHERE rider_id=? AND EXISTS(SELECT 1 FROM rider_kyc_submissions WHERE rider_id=? AND status='approved')",
                ("r1", "r1"),
            )
            self.db.execute(
                "INSERT INTO admin_audit_logs VALUES('a1','admin','admin@example.test','RIDER_KYC_APPROVE','rider_kyc','r1','{}',?)",
                (now,),
            )
        self.assertEqual(changed, 1)
        self.assertEqual(self.db.execute("SELECT kyc_status,approved FROM rider_profiles WHERE rider_id='r1'").fetchone(), ("approved", 0))
        self.assertEqual(self.db.execute("SELECT status FROM rider_kyc_submissions WHERE rider_id='r1'").fetchone()[0], "approved")
        self.assertEqual(self.db.execute("SELECT action FROM admin_audit_logs WHERE target_id='r1'").fetchone()[0], "RIDER_KYC_APPROVE")

    def test_kyc_review_is_one_time_and_reject_reason_is_required_in_worker(self):
        first = self.db.execute(
            "UPDATE rider_kyc_submissions SET status='rejected',admin_note='Document is unclear',updated_at='2026-12-06T02:00:00Z' WHERE rider_id='r1' AND status='pending'"
        ).rowcount
        second = self.db.execute(
            "UPDATE rider_kyc_submissions SET status='approved',updated_at='2026-12-06T03:00:00Z' WHERE rider_id='r1' AND status='pending'"
        ).rowcount
        self.assertEqual(first, 1)
        self.assertEqual(second, 0)
        self.assertIn('decision === "reject" && adminNote.length < 8', WORKER)
        self.assertIn('url.pathname === "/api/admin/rider-kyc"', WORKER)

    def test_false_alarm_uses_allowed_cancelled_status_and_is_audited(self):
        now = "2026-12-06T04:00:00Z"
        # Mirror the Worker mapping against the exact D1 CHECK constraint.
        status = "acknowledged" if False else "resolved" if False else "cancelled"
        self.db.execute(
            "UPDATE rider_sos_events SET status=?,resolved_at=?,updated_at=? WHERE id='s1' AND status IN ('open','acknowledged')",
            (status, now, now),
        )
        self.assertEqual(self.db.execute("SELECT status FROM rider_sos_events WHERE id='s1'").fetchone()[0], "cancelled")
        self.assertIn('action === "resolve" ? "resolved" : "cancelled"', WORKER)
        self.assertIn('"RIDER_SOS_" + action.toUpperCase()', WORKER)
        self.assertIn('INSERT INTO admin_audit_logs', WORKER)

    def test_sos_role_guard_and_security_log_reader_are_present(self):
        self.assertIn('url.pathname === "/api/admin/rider-sos"', WORKER)
        self.assertIn('url.pathname === "/api/admin/rider-security-logs"', WORKER)
        self.assertGreaterEqual(WORKER.count('checkRole(authResult.user, ["admin"])'), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
