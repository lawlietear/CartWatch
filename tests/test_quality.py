"""Acceptance checks are leased/budgeted but never price observations."""
import copy
from datetime import timedelta
from concurrent.futures import ThreadPoolExecutor
import unittest

from cartwatch.store import Store
from cartwatch.safety import CollectionDeferred
from test_trends_safety import Fixture

class QualityTests(Fixture, unittest.TestCase):
    def check(self):
        job = self.store.enqueue_job("jd", "check")
        self.assertEqual(self.store.claim_job("checker", [], job["id"])["id"], job["id"])
        return job

    def test_check_does_not_create_items_history_or_alerts(self):
        job = self.check()
        result = self.store.finish_job(job["id"], self.snapshot())
        self.assertTrue(result["check"])
        self.assertEqual(result["checked"], 1)
        self.assertEqual(result["accepted"], 0)
        self.assertEqual(self.store.list_items(), [])
        with self.store._connection() as conn:
            for table in ["observations", "events", "scans", "contexts"]:
                self.assertEqual(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0)

    def test_very_low_check_does_not_change_existing_goal_minimum_or_price(self):
        item = self.observe(10000, age=1)
        self.store.update_item(item, {"target_fen": 5000})
        before = self.store.list_items()
        job = self.check()
        self.store.finish_job(job["id"], self.snapshot(100))
        self.assertEqual(before, self.store.list_items())
        self.assertEqual(len(self.store.history(item)), 1)
        self.assertEqual(self.store.build_report()["alerts"], [])

    def test_checks_can_repeat_during_automatic_gap_and_count_against_budget(self):
        job = self.check()
        self.store.finish_job(job["id"], self.snapshot())
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("jd", "scheduled")
        second = self.check()
        self.assertNotEqual(second["id"], job["id"])
        self.store.finish_job(second["id"], self.snapshot())
        restored = Store(self.db)
        self.assertEqual(restored.safety_status()["jd"]["scans_last_24h"], 2)

    def test_identical_check_retry_is_idempotent_without_ingest(self):
        job = self.check(); data = self.snapshot()
        first = self.store.finish_job(job["id"], data)
        repeated = self.store.finish_job(job["id"], data)
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(first["snapshot_hash"], repeated["snapshot_hash"])
        self.assertEqual(self.store.list_items(), [])

    def test_conflicting_check_retry_rejected(self):
        job = self.check(); data = self.snapshot()
        self.store.finish_job(job["id"], data)
        bad = copy.deepcopy(data); bad["items"][0]["price_fen"] = 5000; bad["items"][0]["price_text"] = "¥50.00"
        with self.assertRaises(ValueError): self.store.finish_job(job["id"], bad)

    def test_expired_check_never_promotes_rows(self):
        job = self.check(); self.now += timedelta(minutes=4)
        with self.assertRaises(ValueError): self.store.finish_job(job["id"], self.snapshot())
        self.assertEqual(self.store.list_items(), [])

    def test_check_above_ten_distinct_rows_is_rejected(self):
        job = self.check(); data = self.snapshot(); original = data["items"][0]
        data["items"] = [{**original, "product_id": str(i+1), "sku_id": str(i+1), "url": f"https://item.jd.com/{i+1}.html"} for i in range(11)]
        data["expected_count"] = None
        with self.assertRaises(ValueError): self.store.finish_job(job["id"], data)
        self.assertEqual(self.store.list_items(), [])

    def test_invalid_price_cannot_be_valid_check_sample(self):
        job = self.check(); data = self.snapshot(); data["items"][0]["price_text"] = "定金100元"
        result = self.store.finish_job(job["id"], data)
        self.assertEqual(result["checked"], 0)
        self.assertEqual(result["rejected"], 1)

    def test_normal_claim_never_executes_check_and_check_id_never_claims_normal(self):
        job = self.store.enqueue_job("jd", "check")
        self.assertIsNone(self.store.claim_job("normal", ["jd"]))
        self.assertIsNone(self.store.claim_job("wrong", [], "missing"))
        self.assertIsNotNone(self.store.claim_job("check", [], job["id"]))
        self.assertIsNone(self.store.claim_job("check", ["jd"]))

    def test_check_is_separate_from_pending_schedule_and_survives_schedule_toggle(self):
        job = self.store.enqueue_job("jd", "scheduled")
        check = self.store.enqueue_job("jd", "check")
        self.assertNotEqual(check["id"], job["id"])
        self.assertEqual(check["reason"], "check")
        self.assertEqual(self.store.cancel_pending_scheduled(["jd"]), 1)
        self.assertEqual(self.store.claim_job("checker", [], check["id"])["id"], check["id"])

    def test_check_queues_during_running_scan_without_reclassifying_it(self):
        scan = self.store.enqueue_job("jd")
        self.store.claim_job("worker", ["jd"])
        check = self.store.enqueue_job("jd", "check")
        self.assertNotEqual(check["id"], scan["id"])
        self.assertIsNone(self.store.claim_job("checker", [], check["id"]))
        self.store.finish_job(scan["id"], self.snapshot())
        self.assertEqual(self.store.claim_job("checker", [], check["id"])["id"], check["id"])

    def test_claim_filters_prevent_unapproved_platform(self):
        self.store.enqueue_job("jd"); tb = self.store.enqueue_job("taobao")
        self.assertIsNone(self.store.claim_job("none", []))
        self.assertEqual(self.store.claim_job("tb-only", ["taobao"])["id"], tb["id"])
        self.assertIsNone(self.store.claim_job("tb-only", ["jd"]))
        for invalid in ["jd", {}, ["bad"], [None]]:
            with self.assertRaises(ValueError): self.store.claim_job("bad", invalid)

    def test_concurrent_checks_still_lease_only_one_global_job(self):
        jd = self.store.enqueue_job("jd", "check"); tb = self.store.enqueue_job("taobao", "check")
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda pair: self.store.claim_job(pair[0], [], pair[1]), [("one", jd["id"]), ("two", tb["id"])]))
        self.assertEqual(sum(result is not None for result in results), 1)

    def test_check_verification_failure_remains_paused_across_restart(self):
        job = self.check()
        self.store.finish_job(job["id"], self.snapshot(items=[], status="verification_required", coverage="unknown", expected_count=None))
        self.assertTrue(Store(self.db).safety_status()["jd"]["manual_hold"])
        self.assertEqual(self.store.list_items(), [])

    def test_equal_timestamp_jobs_keep_enqueue_order_not_random_uuid_order(self):
        from unittest.mock import patch
        with patch('cartwatch.store.uuid.uuid4', side_effect=[
                'ffffffff-ffff-4fff-8fff-ffffffffffff',
                '00000000-0000-4000-8000-000000000000']):
            first = self.store.enqueue_job('jd')
            self.store.enqueue_job('taobao')
        self.assertEqual(self.store.claim_job('fifo')['id'], first['id'])
