import os
import pathlib
import sqlite3
import unittest

ROOT = pathlib.Path(__file__).resolve().parent
POC = pathlib.Path(os.environ.get("TERRAPOD_POC_ROOT", ROOT.parent / "cloudflare-poc"))
MIGRATIONS = sorted((POC / "migrations").glob("*.sql"))


class OperatorQueriesTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.assertTrue(MIGRATIONS, "Set TERRAPOD_POC_ROOT to the pinned Cloudflare PoC directory")
        for migration in MIGRATIONS:
            self.db.executescript(migration.read_text())
        self.db.executescript("""
            INSERT INTO workspaces (id, name, created_at)
            VALUES ('ws-queue', 'queued', unixepoch()), ('ws-live', 'live', unixepoch()),
                   ('ws-diverged', 'diverged', unixepoch()), ('ws-recovered', 'recovered', unixepoch());
            INSERT INTO managed_runs (id, workspace_id, actor, status, runner_policy, created_at, updated_at)
            VALUES ('run-plan', 'ws-queue', 'fixture', 'queued', 'hosted', unixepoch()-400, unixepoch()-400),
                   ('run-apply', 'ws-queue', 'fixture', 'apply_queued', 'private', unixepoch()-400, unixepoch()-60),
                   ('run-live', 'ws-live', 'fixture', 'applying', 'private', unixepoch()-100, unixepoch()-80),
                   ('run-diverged', 'ws-diverged', 'fixture', 'applying', 'hosted', unixepoch()-120, unixepoch()-100);
            UPDATE managed_runs
            SET lease_expires = unixepoch()-10, lease_nonce = 'fixture-nonce', lease_owner = 'listener-fixture'
            WHERE id = 'run-live';
            UPDATE managed_runs SET status = 'state_diverged' WHERE id = 'run-diverged';
            INSERT INTO listener_pools (id, name, namespace, created_at)
            VALUES ('pool-fixture', 'example', 'example', unixepoch());
            INSERT INTO private_listeners (id, namespace, fingerprint, public_key, expires_at, heartbeat_at, capacity, active_runs)
            VALUES ('listener-fixture', 'example', 'unused-fingerprint', 'unused-key', unixepoch()+600, unixepoch()-25, 4, 1);
            INSERT INTO listener_names (name, pool_id, listener_id)
            VALUES ('example', 'pool-fixture', 'listener-fixture');
            INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at)
            VALUES ('sv-pending', 'ws-queue', 'fixture', 0, 0, 'unused', 'unused', unixepoch()-60, unixepoch()-120),
                   ('sv-delivered', 'ws-live', 'fixture', 0, 0, 'unused', 'unused', unixepoch()+60, unixepoch()-120);
            INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at, recovery_reason)
            VALUES ('sv-recovery', 'ws-recovered', 'recovery:sv-recovery', 1, 0, 'unused', 'unused', unixepoch()+60, unixepoch()-120, 'reviewed');
            UPDATE state_versions SET committed_at = unixepoch()-120 WHERE id = 'sv-delivered';
            UPDATE state_versions SET committed_at = unixepoch()-60, upload_id = 'upl-recovery'
              WHERE id = 'sv-recovery';
            UPDATE outbox SET delivered_at = created_at + 30 WHERE id = 'sv-delivered';
            INSERT INTO transfers (id, version_id, wrapped_key, expires_at)
            VALUES ('upl-state', 'sv-pending', 'unused-key', unixepoch()-30),
                   ('upl-other', 'sv-recovery', 'unused-key', unixepoch()-30);
            INSERT INTO configuration_versions
              (id, workspace_id, actor, source, status, auto_queue_runs, speculative, grant_expires, created_at)
            VALUES ('cv-pending', 'ws-queue', 'fixture', 'fixture', 'pending', 0, 0, unixepoch()-60, unixepoch()-120);
            INSERT INTO configuration_transfers (id, configuration_id, staging_key, wrapped_key, expires_at)
            VALUES ('upl-config', 'cv-pending', 'unused-stage', 'unused-key', unixepoch()-35);
            INSERT INTO upstream_artifact_transfers
              (id, run_id, phase, kind, nonce, token_hash, staging_key, object_key, wrapped_key, expires_at, checked_at)
            VALUES ('upl-artifact', 'run-live', 'apply', 'apply-log', 'unused', 'unused', 'unused-stage', 'unused-object',
                    'unused-key', unixepoch()-40, 0),
                   ('upl-checked', 'run-live', 'apply', 'apply-log', 'unused', 'unused', 'other-stage', 'other-object',
                    'unused-key', unixepoch()-40, unixepoch()-15);
        """)

    def query(self, name):
        sql = (ROOT / "sql" / f"{name}.sql").read_text()
        return [dict(row) for row in self.db.execute(sql)]

    def test_outbox(self):
        self.assertEqual(self.query("outbox-backlog")[0]["pending_events"], 1)
        delivered, = self.query("outbox-delivery")
        self.assertEqual((delivered["event_id"], delivered["delivery_seconds"]), ("sv-delivered", 30))
        self.db.execute("UPDATE outbox SET delivered_at = unixepoch()")
        self.assertEqual(self.query("outbox-backlog")[0]["pending_events"], 0)
        self.assertIsNone(self.query("outbox-backlog")[0]["oldest_pending_seconds"])

    def test_runs_and_listener(self):
        plan, apply = self.query("run-queue")
        self.assertEqual((plan["run_id"], apply["run_id"], apply["queued_at"] - plan["queued_at"]),
                         ("run-plan", "run-apply", 340))
        stale, = self.query("stale-leases")
        self.assertEqual((stale["attempt_id"], stale["runner_kind"]), ("run-live:apply", "private"))
        prelaunch, = self.query("private-prelaunch")
        self.assertEqual(prelaunch["attempt_id"], stale["attempt_id"])
        listener, = self.query("listener-health")
        self.assertEqual((listener["pool_id"], listener["capacity"], listener["active_runs"]), ("pool-fixture", 4, 1))
        self.assertIn("state_diverged", {row["status"] for row in self.query("run-history")})
        self.db.execute("UPDATE managed_runs SET job_name = 'job-fixture' WHERE id = 'run-live'")
        self.assertEqual(self.query("private-prelaunch"), [])

    def test_pool_readiness(self):
        self.db.executescript("""
            INSERT INTO listener_pools (id, name, namespace, created_at)
            VALUES ('pool-empty', 'empty', 'example', unixepoch());
            INSERT INTO private_listeners
              (id, namespace, fingerprint, public_key, expires_at, heartbeat_at, capacity, active_runs, revoked)
            VALUES
              ('listener-expired', 'example', 'expired', 'unused', unixepoch()-1, unixepoch()-1, 10, 0, 0),
              ('listener-stale', 'example', 'stale', 'unused', unixepoch()+600, unixepoch()-181, 10, 0, 0),
              ('listener-revoked', 'example', 'revoked', 'unused', unixepoch()+600, unixepoch()-1, 10, 0, 1),
              ('listener-full', 'example', 'full', 'unused', unixepoch()+600, unixepoch()-1, 1, 2, 0),
              ('listener-rotated', 'example', 'rotated', 'unused', unixepoch()-1, unixepoch()-1, 2, 0, 0);
            INSERT INTO listener_names (name, pool_id, listener_id)
            SELECT id, 'pool-fixture', id FROM private_listeners WHERE id != 'listener-fixture';
            INSERT INTO listener_certificates (fingerprint, listener_id, public_key, expires_at)
            VALUES ('replacement', 'listener-rotated', 'unused', unixepoch()+600);
        """)
        empty, ready = self.query("pool-readiness")
        self.assertEqual((empty["pool_id"], empty["fresh_listeners"], empty["reported_available_slots"]),
                         ("pool-empty", 0, 0))
        self.assertEqual((ready["pool_id"], ready["fresh_listeners"], ready["reported_available_slots"]),
                         ("pool-fixture", 3, 5))

    def test_state(self):
        diverged, = self.query("diverged-workspaces")
        self.assertEqual(diverged["latest_diverged_run_id"], "run-diverged")
        recovered, = self.query("recovery-audit")
        self.assertEqual(
            (recovered["state_version_id"], recovered["transfer_id"], recovered["is_current_version"],
             recovered["state_diverged"]),
            ("sv-recovery", "upl-recovery", 1, 0),
        )
        self.assertTrue({"state.commit", "state.recovered"} <= {r["action"] for r in self.query("state-activity")})

    def test_expired_transfers(self):
        self.assertEqual(
            [row["transfer_id"] for row in self.query("expired-transfers")],
            ["upl-artifact", "upl-config", "upl-state"],
        )


if __name__ == "__main__":
    unittest.main()
