"""Production safety limits plus exact-time price analytics, using isolated data."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import json
import random
import tempfile
import unittest
from unittest.mock import patch
import uuid

from cartwatch.config import Config
from cartwatch.store import Store, _iso
from cartwatch.scheduler import Scheduler
from cartwatch.safety import CollectionDeferred
from cartwatch.reporting import render_markdown
from cartwatch.agent import agent_view, build_prompt
from cartwatch import trends


class Fixture:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "data.sqlite3"
        self.store = Store(self.db)
        self.now = datetime(2026, 11, 14, 12, tzinfo=timezone.utc)
        self.clock = patch("cartwatch.store._utcnow", side_effect=lambda: self.now)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    def snapshot(self, price=10000, age=0, quantity=1, **changes):
        value = {"schema_version": 1, "run_id": str(uuid.uuid4()), "platform": "jd", "account_key": "test",
                 "captured_at": (self.now - timedelta(hours=age)).isoformat(), "source_url": "https://cart.jd.com/cart_index",
                 "status": "ok", "coverage": "complete", "expected_count": 1, "errors": [],
                 "items": [{"product_id": "123", "sku_id": "123", "title": "测试", "spec_text": "黑色", "shop": "店铺",
                            "url": "https://item.jd.com/123.html", "quantity": quantity, "price_fen": price,
                            "price_kind": "cart_display", "price_text": f"¥{price / 100:.2f}", "promotion_text": "",
                            "region_key": "shandong", "confidence": "high"}]}
        value.update(changes)
        return value

    def taobao_snapshot(self, **changes):
        changes.setdefault("platform", "taobao")
        changes.setdefault("source_url", "https://cart.taobao.com/cart.htm")
        value = self.snapshot(**changes)
        for row in value["items"]:
            row["url"] = "https://item.taobao.com/item.htm?id=" + row["product_id"]
        return value

    def observe(self, price, age=0, **kwargs):
        result = self.store.ingest(self.snapshot(price, age, **kwargs))
        self.assertEqual(result["accepted"], 1)
        return self.store.list_items()[0]["id"]

    def job(self, platform="jd"):
        job = self.store.enqueue_job(platform)
        claimed = self.store.claim_job("test-worker")
        self.assertEqual(claimed["id"], job["id"])
        return job

    def signal(self, job, status, retry=0, event="signal"):
        return self.store.safety_signal(job["platform"], job["id"], event, status, retry)


class TrendTests(Fixture, unittest.TestCase):
    def test_long_timeline_preserves_extrema_gaps_and_exact_drilldown(self):
        self.store.ingest(self.snapshot(990000, age=400, quantity=2))
        self.store.ingest(self.snapshot(15000, age=300))
        for age in range(200, -1, -1):
            price = 100 if age == 123 else 12000 + (age % 2) * 1000
            self.store.ingest(self.snapshot(price, age=age))
        listing = self.store.timeline(8760, 60)
        item_id, row = next(iter(listing["items"].items()))
        self.assertEqual((row["window"]["sample_count"], row["window"]["low_fen"], row["window"]["high_fen"]),
                         (202, 100, 15000))
        self.assertEqual(len(row["segments"]), 2)
        self.assertLess(len(row["segments"][1]), 201)
        self.assertIn([_iso(self.now-timedelta(hours=123)), 100], row["segments"][1])
        self.assertGreater(row["count"], len(row["recent_changes"]))
        full = self.store.timeline(8760, 60, item_id=item_id, end=listing["end"])["events"]
        self.assertEqual((len(full), full[-1], full[0]["after_gap"]), (row["count"], row["recent_changes"][-1], True))
        low = next(point for point in full if point["price_fen"] == 100)
        self.assertEqual(low["previous_fen"], 12000)
        week = self.store.timeline(168, 60)["items"][item_id]
        self.assertEqual(week["window"]["sample_count"], 169)
        self.assertEqual(len(week["segments"]), 1)

    def test_price_windows_measure_net_change_and_keep_current_conditions(self):
        for age, price in [
            (55, 10000), (49, 10000), (47, 9000), (25, 9500),
            (23.9, 8000), (12, 8000), (8, 7000), (4, 7500), (0, 7500),
        ]:
            self.observe(price, age)

        single = self.snapshot(8600, 6)
        single["items"] = [{
            **single["items"][0],
            "product_id": "456",
            "sku_id": "456",
            "title": "只有一次观察",
            "url": "https://item.jd.com/456.html",
        }]
        self.assertEqual(self.store.ingest(single)["accepted"], 1)

        items = {item["sku_id"]: item for item in self.store.list_items(60)}
        item = items["123"]
        day = item["price_windows"]["24"]
        two_days = item["price_windows"]["48"]
        self.assertEqual(
            (day["reference_fen"], day["reference_at"], day["last_fen"],
             day["last_at"], day["change_fen"], day["start"], day["end"]),
            (9500, trends.stamp(self.now - timedelta(hours=25)), 7500,
             trends.stamp(self.now), -2000,
             trends.stamp(self.now - timedelta(hours=24)), trends.stamp(self.now)),
        )
        self.assertTrue(day["has_sampling_gap"])
        self.assertEqual(
            (two_days["reference_fen"], two_days["reference_at"],
             two_days["last_fen"], two_days["last_at"], two_days["change_fen"]),
            (10000, trends.stamp(self.now - timedelta(hours=49)), 7500,
             trends.stamp(self.now), -2500),
        )
        self.assertTrue(two_days["has_sampling_gap"])
        self.assertEqual(
            [(change["previous_fen"], change["price_fen"]) for change in item["recent_changes"]],
            [(10000, 9000), (9000, 9500), (9500, 8000), (8000, 7000), (7000, 7500)],
        )
        self.assertEqual(
            item["recent_changes"][-1]["price_fen"],
            item["price_fen"],
            "the latest repeated sample should not create an extra price change",
        )
        one_sample = items["456"]["price_windows"]["24"]
        self.assertIsNone(one_sample["change_fen"])
        self.assertEqual(one_sample["reference_fen"], 8600)
        self.assertEqual(one_sample["last_fen"], 8600)
        self.assertEqual(one_sample["reference_at"], one_sample["last_at"])
        self.assertTrue(one_sample["has_sampling_gap"])

    def test_recent_item_changes_include_window_baseline_and_rebounds_without_starring(self):
        self.observe(15000, 60)
        self.observe(14000, 49)
        self.observe(12000, 48)
        self.observe(12000, 25)
        self.observe(14500, 24)
        self.observe(5000, 2, quantity=2)
        self.observe(13000, 1)
        self.observe(13000)
        item = self.store.list_items(60)[0]
        self.assertFalse(item["priority"])
        self.assertTrue(item["seen_in_latest_scan"])
        self.assertEqual([(c["at"], c["previous_fen"], c["price_fen"]) for c in item["recent_changes"]], [
            (trends.stamp(self.now - timedelta(hours=48)), 14000, 12000),
            (trends.stamp(self.now - timedelta(hours=24)), 12000, 14500),
            (trends.stamp(self.now - timedelta(hours=1)), 14500, 13000),
        ])
        self.assertFalse(item["recent_changes"][0]["after_gap"])
        self.assertTrue(item["recent_changes"][-1]["after_gap"])

    def test_priority_migration_and_price_change_survive_repeated_prices(self):
        item_id = self.observe(32900, 3)
        self.store.update_item(item_id, {"watch": False, "target_fen": 30000})
        with self.store._connection(write=True) as conn:
            conn.execute("ALTER TABLE items DROP COLUMN priority")
        self.store = Store(self.db)
        item = self.store.list_items()[0]
        self.assertEqual((item["priority"], item["watch"], item["target_fen"]), (False, False, 30000))
        self.observe(29900, 2)
        self.observe(29900, 1)
        self.observe(29900)
        self.store.update_item(item_id, {"priority": True})
        item = self.store.list_items(60)[0]
        self.assertTrue(item["priority"])
        self.assertFalse(item["watch"])
        self.assertEqual(item["last_change"]["at"], trends.stamp(self.now - timedelta(hours=2)))
        self.assertEqual(item["last_seen"], trends.stamp(self.now))
        self.assertEqual((item["last_change"]["previous_fen"], item["last_change"]["price_fen"]), (32900, 29900))
        self.assertEqual(len(self.store.history(item_id)), 4)
        self.store.update_item(item_id, {"priority": False})
        self.assertEqual(self.store.build_report()["focus"]["items"], [])

    def test_focus_report_preserves_target_hit_and_rebound(self):
        self.now -= timedelta(hours=4)
        item_id = self.observe(32900)
        self.store.update_item(item_id, {"priority": True, "target_fen": 30000, "watch": False})
        self.now += timedelta(hours=4)
        self.observe(29900, 3)
        self.observe(29900, 2)
        self.observe(29900, 1)
        self.observe(31900)
        report = self.store.build_report(4, expected_interval_minutes=60)
        focus = report["focus"]["items"][0]
        self.assertEqual(report["focus"]["summary"]["target_reached"], 1)
        self.assertEqual([row["price_fen"] for row in focus["changes"]], [29900, 31900])
        self.assertEqual([row["price_fen"] for row in focus["target_hits"]], [29900])
        self.assertTrue(focus["changes"][0]["new_low"])
        self.assertIn("¥299.00", render_markdown(report, brief=True))
        self.assertIn("最近采样 ¥319.00", render_markdown(report, brief=True))
        cfg = Config(self.temp.name)
        cfg.update({"scan_enabled": False, "scan_interval_minutes": 60,
                    "reports": {"enabled": True, "mode": "daily", "times": ["20:00"], "since_hours": 4}})
        scheduler = Scheduler(self.store, cfg)
        scheduler.tick(self.now)
        with scheduler.report_lock:
            pass
        reports = Path(self.temp.name) / "reports"
        saved = json.loads((reports / "latest.json").read_text())
        self.assertEqual(saved["focus"], report["focus"])
        self.assertEqual((reports / "latest.md").read_text(), render_markdown(saved, brief=True))
        self.assertEqual(scheduler.status()["delivery"], "local_files_only")
        self.assertEqual(self.store.list_jobs(), [])
        self.assertEqual(self.store.build_report(2)["focus"]["items"][0]["target_hits"], [])
        self.now += timedelta(minutes=10)
        self.observe(29800, quantity=2)
        self.assertFalse(self.store.list_items()[0]["target_context_matches"])
        self.assertEqual(self.store.build_report(4)["focus"]["items"][0]["target_hits"], [])

    def test_focus_distinguishes_observed_same_price_from_missing_latest_sample(self):
        item_id = self.observe(10000, 1)
        self.observe(10000, .2)
        self.store.update_item(item_id, {"priority": True})
        report = self.store.build_report(1, expected_interval_minutes=60)
        self.assertEqual(report["focus"]["summary"]["flat"], 1)
        self.store.ingest(self.snapshot(expected_count=0, items=[]))
        report = self.store.build_report(1, expected_interval_minutes=60)
        self.assertEqual(report["focus"]["summary"]["insufficient"], 1)
        self.assertFalse(self.store.list_items(60)[0]["seen_in_latest_scan"])
        self.assertIn("最近一轮未取得该商品", render_markdown(report, brief=True))

    def test_hourly_buckets_net_range_mean_and_real_timestamps(self):
        for age, price in [(3, 10000), (2, 9000), (1, 9500), (0, 8000)]:
            item = self.observe(price, age)
        data = self.store.trend(item, hours=3, expected_interval_minutes=60)
        self.assertEqual((data["sample_count"], data["change_fen"], data["low_fen"], data["high_fen"]), (4, -2000, 8000, 10000))
        self.assertEqual(data["sample_mean_fen"], 9125)
        self.assertEqual((data["increases"], data["decreases"], data["change_percent"]), (1, 2, -20))
        self.assertEqual([row["sample_count"] for row in data["buckets"]], [1, 1, 2])
        self.assertFalse(data["has_sampling_gap"])

    def test_empty_hours_are_null_and_break_cross_bucket_comparison(self):
        item = self.observe(10000, 3)
        self.observe(8000)
        data = self.store.trend(item, hours=3, expected_interval_minutes=60)
        self.assertEqual(data["empty_buckets"], 1)
        self.assertIsNone(data["buckets"][1]["close_fen"])
        self.assertIsNone(data["buckets"][2]["change_fen"])
        self.assertTrue(data["has_sampling_gap"])
        self.assertEqual(data["changes_across_gaps"], 1)
        self.assertEqual(data["decreases"], 0)

    def test_recent_reference_is_explicit_not_fake_opening_price(self):
        item = self.observe(10000, 1.1)
        self.observe(9000, .1)
        data = self.store.trend(item, hours=1, expected_interval_minutes=60)
        self.assertTrue(data["reference_before_start"])
        self.assertEqual(data["change_fen"], -1000)
        self.assertEqual(data["sample_count"], 1)

    def test_exact_start_sample_preferred_over_previous_sample(self):
        item = self.observe(10000, 1.2)
        self.observe(5000, 1)
        self.observe(4000)
        data = self.store.trend(item, hours=1)
        self.assertEqual(data["change_fen"], -1000)
        self.assertFalse(data["reference_before_start"])

    def test_stale_reference_is_not_used_for_one_sample_trend(self):
        item = self.observe(10000, 10)
        self.observe(9000)
        data = self.store.trend(item, hours=1, expected_interval_minutes=60)
        self.assertIsNone(data["change_fen"])
        self.assertEqual(data["direction"], "insufficient")

    def test_no_sample_does_not_reuse_old_price_as_current(self):
        item = self.observe(10000, 4)
        data = self.store.trend(item, hours=1, expected_interval_minutes=60)
        self.assertIsNone(data["last_fen"])
        self.assertTrue(data["end_sample_stale"])
        self.assertIsNone(data["change_fen"])

    def test_quantity_account_and_price_kind_are_isolated(self):
        item = self.observe(10000, 2)
        self.observe(1000, 1, quantity=2)
        self.observe(2000, quantity=2)
        other = self.snapshot(1, age=.5, quantity=2, account_key="other")
        self.store.ingest(other)
        data = self.store.trend(item, hours=3)
        self.assertEqual((data["sample_count"], data["low_fen"], data["change_fen"]), (2, 1000, 1000))
        self.assertEqual(data["context"]["quantity"], 2)

    def test_late_samples_sort_by_capture_not_arrival_time(self):
        item = self.observe(9000)
        self.observe(10000, 2)
        self.observe(9500, 1)
        data = self.store.trend(item, hours=2)
        self.assertEqual(data["change_fen"], -1000)
        self.assertEqual(data["last_fen"], 9000)

    def test_duplicate_timestamp_is_one_trend_sample(self):
        item = self.observe(10000, 1)
        self.observe(10000, 1)
        data = self.store.trend(item, hours=2)
        self.assertEqual(data["sample_count"], 1)
        self.assertIsNone(data["change_fen"])

    def test_timestamp_overflow_is_validation_error(self):
        for value in ("0001-01-01T00:00:00+14:00", "9999-12-31T23:59:59-14:00"):
            with self.assertRaises(ValueError):
                trends.parse_time(value)

    def test_custom_timezone_window_and_bounds(self):
        item = self.observe(10000, 1)
        self.observe(9000)
        data = self.store.trend(item, start="2026-11-14T19:00:00+08:00", end="2026-11-14T20:00:00+08:00", bucket_minutes=15)
        self.assertEqual((data["sample_count"], len(data["buckets"])), (2, 4))
        for options in ({"hours": 0}, {"hours": True}, {"bucket_minutes": 1}, {"start": "2026-11-14T11:00:00"},
                        {"end": "2030-01-01T00:00:00Z"}, {"hours": 2160, "bucket_minutes": 15},
                        {"start": "2026-11-14T12:00:00Z"}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                self.store.trend(item, **options)

    def test_year_reads_full_matching_history_with_weekly_buckets(self):
        item = self.observe(7000, age=366 * 24)
        self.observe(12000, age=350 * 24)
        self.observe(11000)
        trend = self.store.trend(item, hours=8760, bucket_minutes=10080)
        self.assertEqual((trend["sample_count"], trend["change_fen"], trend["low_fen"]), (2, -1000, 11000))
        self.assertIn(len(trend["buckets"]), (53, 54))
        self.assertTrue(trend["has_sampling_gap"])
        self.assertTrue(all(bucket["change_fen"] is None for bucket in trend["buckets"]))
        with self.assertRaises(ValueError):
            self.store.trend(item, hours=8761, bucket_minutes=10080)
        with self.assertRaises(ValueError):
            self.store.trend(item, hours=8760, bucket_minutes=60)

    def test_coarse_trend_connects_only_when_underlying_samples_are_continuous(self):
        start = self.now.replace(hour=0)
        end = start + timedelta(days=4)
        rows = [{"captured_at": trends.stamp(start + timedelta(hours=hour)), "price_fen": 10000 - hour}
                for hour in range(96) if hour not in (54, 55, 56)]
        trend = trends.summarize(rows, None, start, end, bucket_minutes=1440, expected_interval_minutes=60)
        self.assertEqual([bucket["change_fen"] for bucket in trend["buckets"]], [None, -24, None, -24])
        self.assertEqual([bucket["sample_count"] for bucket in trend["buckets"]], [24, 24, 21, 24])
        self.assertTrue(trend["has_sampling_gap"])

    def test_report_and_agent_include_trends_and_safety_without_prediction(self):
        item = self.observe(10000, 1)
        self.observe(9000)
        report = self.store.build_report(1, expected_interval_minutes=60)
        self.assertEqual(report["trends"][0]["change_fen"], -1000)
        text = render_markdown(report)
        self.assertIn("区间价格变化", text)
        self.assertIn("采集保护状态", text)
        view = agent_view(report)
        self.assertEqual(view["trends"][0]["item_id"], item)
        self.assertIn("不预测未来", build_prompt(view))
        self.store.update_item(item, {"watch": False})
        self.assertEqual(self.store.build_report()["trends"], [])

    def test_randomized_arithmetic_and_bucket_conservation(self):
        rng = random.Random(20261114)
        start = self.now - timedelta(hours=10)
        for _ in range(100):
            prices = [rng.randrange(1, 1000000) for _ in range(10)]
            rows = [{"captured_at": trends.stamp(start + timedelta(minutes=30 + i * 60)), "price_fen": p} for i, p in enumerate(prices)]
            value = trends.summarize(rows, None, start, self.now, 60, 60)
            self.assertEqual(value["change_fen"], prices[-1] - prices[0])
            self.assertEqual(sum(b["sample_count"] for b in value["buckets"]), len(prices))
            self.assertEqual(value["low_fen"], min(prices))


class SafetyTests(Fixture, unittest.TestCase):
    def test_automatic_gap_survives_restart_and_manual_can_run_immediately(self):
        job = self.job()
        self.store.finish_job(job["id"], self.snapshot())
        self.store = Store(self.db)
        with self.assertRaises(CollectionDeferred): self.store.enqueue_job("jd", "scheduled")
        guard = self.store.safety_status()["jd"]
        self.assertFalse(guard["can_scan"])
        self.assertTrue(guard["can_scan_manually"])
        manual = self.job()
        self.assertNotEqual(manual["id"], job["id"])
        self.store.finish_job(manual["id"], self.snapshot())
        self.now += timedelta(minutes=15)
        scheduled = self.store.enqueue_job("jd", "scheduled")
        self.assertEqual(self.store.claim_job("worker")["id"], scheduled["id"])

    def test_expired_taobao_lease_allows_manual_recovery_without_resetting_auto_cooldown(self):
        expired = self.store.enqueue_job("taobao", "scheduled")
        self.assertEqual(self.store.claim_job("worker-one", ["taobao"])["id"], expired["id"])
        self.now += timedelta(minutes=4)
        guard = self.store.safety_status()["taobao"]
        self.assertEqual(self.store.list_jobs()[0]["status"], "expired")
        self.assertFalse(guard["can_scan"])
        self.assertTrue(guard["can_scan_manually"])
        automatic_deadline = guard["next_allowed_at"]
        self.assertAlmostEqual((trends.parse_time(automatic_deadline) - self.now).total_seconds(), 1800)
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("taobao", "scheduled")
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("taobao", "check")
        self.assertTrue(self.store.safety_status()["jd"]["can_scan"], "Taobao lease cooldown must not block JD")

        manual = self.store.enqueue_job("taobao", "manual")
        self.assertNotEqual(manual["id"], expired["id"])
        claimed = self.store.claim_job("worker-two", ["taobao"])
        self.assertEqual(claimed["id"], manual["id"])
        self.assertGreater(trends.parse_time(claimed["lease_until"]), self.now)
        with self.assertRaisesRegex(ValueError, "no live lease"):
            self.store.finish_job(expired["id"], self.taobao_snapshot())

        self.store.finish_job(manual["id"], self.taobao_snapshot())
        recovered = self.store.safety_status()["taobao"]
        self.assertEqual(recovered["next_allowed_at"], automatic_deadline)
        self.assertFalse(recovered["can_scan"])
        self.assertTrue(recovered["can_scan_manually"])
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("taobao", "scheduled")

    def test_prior_taobao_rate_limit_retry_after_survives_lease_expiry(self):
        job = self.job("taobao")
        before = self.signal(job, "rate_limited", 7200)
        self.now += timedelta(minutes=4)
        guard = self.store.safety_status()["taobao"]
        self.assertEqual(guard["failures"], 1)
        self.assertEqual(guard["next_allowed_at"], before["next_allowed_at"])
        self.assertFalse(guard["can_scan"])
        self.assertFalse(guard["can_scan_manually"])
        for reason in ("scheduled", "check", "manual"):
            with self.subTest(reason=reason), self.assertRaises(CollectionDeferred):
                self.store.enqueue_job("taobao", reason)
        with self.store._connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM safety_events WHERE id=?", ("job:" + job["id"],)).fetchone()[0], 1)

    def test_late_taobao_rate_limit_after_lease_expiry_upgrades_without_double_count(self):
        job = self.job("taobao")
        self.now += timedelta(minutes=4)
        expired = self.store.safety_status()["taobao"]
        self.assertEqual(expired["failures"], 1)
        self.assertTrue(expired["can_scan_manually"])
        late = self.signal(job, "rate_limited", 7200, event="late-rate-limit")
        self.assertEqual(late["failures"], 1)
        self.assertFalse(late["can_scan"])
        self.assertFalse(late["can_scan_manually"])
        self.assertGreaterEqual(trends.parse_time(late["next_allowed_at"]), self.now + timedelta(hours=2))
        with self.store._connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM safety_events WHERE id=?", ("job:" + job["id"],)).fetchone()[0], 1)
        for reason in ("scheduled", "check", "manual"):
            with self.subTest(reason=reason), self.assertRaises(CollectionDeferred):
                self.store.enqueue_job("taobao", reason)

    def test_taobao_plain_failed_result_blocks_manual_and_scheduled(self):
        job = self.job("taobao")
        failed = self.taobao_snapshot(status="failed", coverage="unknown", expected_count=None, items=[], errors=["合成失败"])
        self.store.finish_job(job["id"], failed)
        guard = self.store.safety_status()["taobao"]
        self.assertEqual(guard["failures"], 1)
        self.assertFalse(guard["can_scan"])
        self.assertFalse(guard["can_scan_manually"])
        for reason in ("scheduled", "check", "manual"):
            with self.subTest(reason=reason), self.assertRaises(CollectionDeferred):
                self.store.enqueue_job("taobao", reason)

    def test_taobao_lease_manual_exception_does_not_bypass_daily_budget_or_manual_hold(self):
        self.store.collection_limits = {"min_gap_seconds": 900, "global_gap_seconds": 60, "daily_limit": 1}
        job = self.store.enqueue_job("taobao", "scheduled")
        self.assertEqual(self.store.claim_job("budget-worker", ["taobao"])["id"], job["id"])
        self.now += timedelta(minutes=4)
        budget = self.store.safety_status()["taobao"]
        self.assertEqual(budget["scans_last_24h"], 1)
        self.assertFalse(budget["can_scan_manually"])
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("taobao", "manual")
        guarded = self.store.resume_platform("taobao")
        self.assertFalse(guarded["can_scan_manually"], "manual resume must not reset the rolling 24h budget")

        self.store.collection_limits = {"min_gap_seconds": 0, "global_gap_seconds": 0, "daily_limit": 32}
        self.now += timedelta(hours=24)
        risk_job = self.job("taobao")
        held = self.signal(risk_job, "verification_required")
        self.assertTrue(held["manual_hold"])
        self.assertFalse(held["can_scan_manually"])
        self.now += timedelta(minutes=4)
        held = self.store.safety_status()["taobao"]
        self.assertTrue(held["manual_hold"])
        self.assertEqual(held["failures"], 1, "lease expiry must not double-count an existing risk signal")
        with self.assertRaises(CollectionDeferred):
            self.store.enqueue_job("taobao", "manual")

    def test_legacy_unclassified_cooldown_migrates_conservatively_to_manual_gate(self):
        until = _iso(self.now + timedelta(hours=2))
        with self.store._connection(write=True) as conn:
            conn.execute("""INSERT INTO collection_safety
                (platform,manual_hold,failures,reason,next_allowed_at,updated_at,manual_next_allowed_at)
                VALUES (?,?,?,?,?,?,NULL)""",
                ("taobao", 0, 1, "legacy unclassified cooldown", until, _iso(self.now)))
            conn.execute("ALTER TABLE collection_safety DROP COLUMN manual_next_allowed_at")
        self.store = Store(self.db)
        guard = self.store.safety_status()["taobao"]
        self.assertEqual(guard["next_allowed_at"], until)
        self.assertFalse(guard["can_scan"])
        self.assertFalse(guard["can_scan_manually"])

    def test_two_platforms_and_multiple_workers_are_serial(self):
        self.store.enqueue_job("jd"); self.store.enqueue_job("taobao")
        first = self.store.claim_job("one")
        self.now += timedelta(seconds=61)
        self.assertIsNone(self.store.claim_job("two"))
        self.assertEqual(self.store.claim_job("one")["id"], first["id"])
        self.store.finish_job(first["id"], self.snapshot())
        self.assertEqual(self.store.claim_job("two")["platform"], "taobao")

    def test_global_spacing_after_fast_completion(self):
        self.store.enqueue_job("taobao")
        self.store.enqueue_job("jd", "scheduled")
        first = self.store.claim_job("one")
        payload = self.snapshot(items=[], expected_count=0, platform=first["platform"],
                                source_url="https://cart.taobao.com/cart.htm" if first["platform"] == "taobao" else "https://cart.jd.com/cart_index")
        self.store.finish_job(first["id"], payload)
        self.assertIsNone(self.store.claim_job("two"))
        self.now += timedelta(seconds=60)
        self.assertIsNotNone(self.store.claim_job("two"))

    def test_rolling_budget_cannot_be_reset_by_manual_resume(self):
        for _ in range(32):
            job = self.job()
            self.store.finish_job(job["id"], self.snapshot())
            self.now += timedelta(minutes=16)
        guard = self.store.safety_status()["jd"]
        self.assertEqual(guard["scans_last_24h"], 32)
        self.assertFalse(guard["can_scan"])
        self.assertFalse(guard["can_scan_manually"])
        self.store.resume_platform("jd")
        with self.assertRaises(CollectionDeferred): self.store.enqueue_job("jd")
        self.now += timedelta(hours=24)
        self.job()

    def test_validation_holds_until_explicit_resume_even_after_restart(self):
        job = self.job()
        self.signal(job, "verification_required")
        self.now += timedelta(days=1)
        self.store = Store(self.db)
        self.assertTrue(self.store.safety_status()["jd"]["manual_hold"])
        with self.assertRaises(CollectionDeferred): self.store.enqueue_job("jd")
        self.store.resume_platform("jd")
        self.job()

    def test_rate_limit_honors_retry_after_once_and_cannot_be_resumed_early(self):
        job = self.job()
        first = self.signal(job, "rate_limited", 7200)
        self.now += timedelta(minutes=30)
        repeated = self.signal(job, "rate_limited", 7200, event="another-event-id")
        self.assertEqual(first["next_allowed_at"], repeated["next_allowed_at"])
        self.store.resume_platform("jd")
        with self.assertRaises(CollectionDeferred): self.store.enqueue_job("jd")
        self.now += timedelta(minutes=90)
        self.job()

    def test_expired_risk_job_does_not_double_count_failure(self):
        job = self.job()
        self.signal(job, "rate_limited")
        self.now += timedelta(minutes=4)
        self.assertEqual(self.store.safety_status()["jd"]["failures"], 1)

    def test_late_risk_signal_upgrades_expired_failure_without_double_count(self):
        job = self.job()
        self.now += timedelta(minutes=4)
        self.store.safety_status()
        guard = self.signal(job, "verification_required")
        self.assertEqual(guard["failures"], 1)
        self.assertTrue(guard["manual_hold"])

    def test_expiry_deferral_commits_protection_state(self):
        self.job()
        self.now += timedelta(minutes=4)
        with self.assertRaises(CollectionDeferred): self.store.enqueue_job("jd")
        self.assertEqual(self.store.safety_status()["jd"]["failures"], 1)
        self.assertEqual(self.store.list_jobs()[0]["status"], "expired")

    def test_three_failures_open_manual_circuit_and_backoff_grows(self):
        waits = []
        for _ in range(3):
            job = self.job()
            self.store.finish_job(job["id"], self.snapshot(status="failed", coverage="unknown", items=[], expected_count=0))
            guard = self.store.safety_status()["jd"]
            end = trends.parse_time(guard["next_allowed_at"])
            waits.append(int((end-self.now).total_seconds()))
            self.now = end + timedelta(seconds=1)
        self.assertEqual(waits, [1800, 3600, 7200])
        self.assertTrue(self.store.safety_status()["jd"]["manual_hold"])

    def test_late_success_cannot_clear_risk_hold(self):
        job = self.job()
        self.signal(job, "verification_required")
        self.store.finish_job(job["id"], self.snapshot())
        self.assertTrue(self.store.safety_status()["jd"]["manual_hold"])

    def test_upgrade_seeds_hold_from_old_last_failed_job(self):
        job = self.job()
        self.store.finish_job(job["id"], self.snapshot(status="needs_login", coverage="unknown", items=[], expected_count=0))
        with self.store._connection(write=True) as conn:
            conn.execute("DROP TABLE collection_safety")
            conn.execute("DROP TABLE safety_events")
        upgraded = Store(self.db)
        self.assertTrue(upgraded.safety_status()["jd"]["manual_hold"])
        upgraded.resume_platform("jd")
        self.assertFalse(Store(self.db).safety_status()["jd"]["manual_hold"])

    def test_invalid_signal_cannot_create_guard_for_unclaimed_job(self):
        job = self.store.enqueue_job("jd")
        with self.assertRaises(ValueError): self.signal(job, "rate_limited")
        self.assertTrue(self.store.safety_status()["jd"]["can_scan"])

    def test_concurrent_multi_platform_claims_allow_only_one(self):
        self.store.enqueue_job("jd"); self.store.enqueue_job("taobao")
        with ThreadPoolExecutor(max_workers=8) as pool:
            jobs = list(pool.map(lambda n: self.store.claim_job(str(n)), range(8)))
        self.assertEqual(sum(j is not None for j in jobs), 1)


class IntervalScheduleTests(Fixture, unittest.TestCase):
    def config(self):
        cfg = Config(self.temp.name)
        cfg.update({"scan_enabled": False, "reports": {"mode": "interval", "interval_minutes": 60, "since_hours": 1}})
        return cfg

    def test_hourly_reports_persist_and_do_not_replay_backlog(self):
        cfg = self.config()
        scheduler = Scheduler(self.store, cfg)
        with patch.object(scheduler, "request_report", return_value=True) as run:
            scheduler.tick(self.now); run.assert_not_called()
            self.now += timedelta(hours=1)
            scheduler.tick(self.now); self.assertEqual(run.call_count, 1)
            scheduler.tick(self.now); self.assertEqual(run.call_count, 1)
        restarted = Scheduler(self.store, cfg)
        with patch.object(restarted, "request_report", return_value=True) as run:
            restarted.tick(self.now); run.assert_not_called()
            self.now += timedelta(days=2)
            restarted.tick(self.now); self.assertEqual(run.call_count, 1)
            restarted.tick(self.now); self.assertEqual(run.call_count, 1)

    def test_interval_report_waits_for_collection_but_is_bounded(self):
        scheduler = Scheduler(self.store, self.config())
        scheduler.tick(self.now)
        self.now += timedelta(hours=1)
        self.store.enqueue_job("jd")
        with patch.object(scheduler, "request_report", return_value=True) as run:
            scheduler.tick(self.now); run.assert_not_called()
            self.now += timedelta(minutes=5)
            scheduler.tick(self.now); self.assertEqual(run.call_count, 1)

    def test_config_backward_compatibility_preserves_token_and_old_values(self):
        cfg = self.config()
        old = cfg.get()
        old["reports"].pop("mode"); old["reports"].pop("interval_minutes")
        cfg.path.write_text(json.dumps(old))
        restored = Config(self.temp.name).get()
        self.assertEqual(restored["token"], old["token"])
        self.assertEqual(restored["reports"]["since_hours"], 1)
        self.assertEqual(restored["reports"]["mode"], "daily")
        for change in ({"mode": "bad"}, {"interval_minutes": 10}, {"since_hours": 0}):
            with self.assertRaises(ValueError): cfg.update({"reports": change})

    def test_corrupt_next_report_is_preserved_and_recovered(self):
        cfg = self.config()
        (Path(self.temp.name)/"schedule-state.json").write_text('{"next_report":"bad"}')
        scheduler = Scheduler(self.store, cfg)
        self.assertIn("recovery_notice", scheduler.state)


if __name__ == "__main__":
    unittest.main()
