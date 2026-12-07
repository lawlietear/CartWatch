"""Risk-oriented tests: identity, price contexts, partial scans and retries."""
from __future__ import annotations

import copy
from contextlib import closing
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from cartwatch.reporting import render_markdown
from cartwatch.store import Store


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / "cartwatch.sqlite3"
        self.store = Store(self.db, collection_limits={"min_gap_seconds": 0, "global_gap_seconds": 0, "daily_limit": 10000})
        self.now = datetime(2026, 11, 3, 4, 0, 0, tzinfo=timezone.utc)
        self.clock = patch("cartwatch.store._utcnow", side_effect=lambda: self.now)
        self.clock.start()
        self.sequence = 0

    def tearDown(self):
        self.clock.stop()
        self.temp.cleanup()

    def row(self, fen=10000, **changes):
        value = {
            "product_id": "123456", "sku_id": "123456", "spec_text": "黑色 256GB",
            "title": "测试商品", "shop": "测试店铺", "url": "https://item.jd.com/123456.html",
            "quantity": 1, "price_fen": fen, "price_kind": "cart_display",
            "price_text": f"¥{fen // 100}.{fen % 100:02d}", "promotion_text": "",
            "region_key": "济南", "confidence": "high",
        }
        value.update(changes)
        return value

    def snapshot(self, rows=None, **changes):
        self.sequence += 1
        if rows is None:
            rows = [self.row()]
        value = {
            "schema_version": 1, "run_id": f"run-{self.sequence}", "platform": "jd",
            "account_key": "default", "captured_at": self.now.isoformat().replace("+00:00", "Z"),
            "source_url": "https://cart.jd.com/cart_index", "status": "ok",
            "coverage": "complete", "expected_count": len(rows), "errors": [], "items": rows,
        }
        value.update(changes)
        return value

    def advance(self, **kwargs):
        self.now += timedelta(**kwargs)

    def item(self):
        return self.store.list_items()[0]

    def test_initial_observation_does_not_claim_a_price_drop(self):
        result = self.store.ingest(self.snapshot())
        self.assertEqual((result["accepted"], result["alerts_created"]), (1, 0))
        item = self.item()
        self.assertIs(item["watch"], True)
        self.assertEqual(item["monitor_low_fen"], 10000)
        self.assertIsNone(item["previous_price_fen"])
        self.assertNotIn("identity", item)
        self.assertEqual(len(self.store.history(item["id"])), 1)

    def test_drop_and_low_are_one_event_with_exact_fen(self):
        self.store.ingest(self.snapshot([self.row(10001)]))
        self.advance(minutes=1)
        result = self.store.ingest(self.snapshot([self.row(9999)]))
        self.assertEqual(result["alerts_created"], 1)
        event = self.store.build_report()["alerts"][0]
        self.assertEqual((event["type"], event["price_fen"], event["previous_price_fen"]), ("new_low", 9999, 10001))
        self.assertEqual(self.item()["previous_price_fen"], 10001)

    def test_drop_above_previous_minimum_is_not_new_low(self):
        for fen in (8000, 10000, 9000):
            self.store.ingest(self.snapshot([self.row(fen)]))
            self.advance(minutes=1)
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "price_drop")
        self.assertEqual(self.item()["monitor_low_fen"], 8000)

    def test_target_reached_once_until_price_recrosses(self):
        self.store.ingest(self.snapshot())
        self.store.update_item(self.item()["id"], {"target_fen": 9500})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9500)]))
        event = self.store.build_report()["alerts"][0]
        self.assertEqual(event["type"], "target_reached")
        self.store.ack_alerts([event["id"]])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9500)]))
        self.assertEqual(self.store.build_report()["alerts"], [])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9700)]))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9500)]))
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")

    def test_new_target_below_current_value_waits_for_observation(self):
        self.store.ingest(self.snapshot())
        self.store.update_item(self.item()["id"], {"target_fen": 11000})
        self.assertFalse(self.store.build_report()["alerts"])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot())
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")

    def test_watch_disabled_still_records_without_alerting(self):
        self.store.ingest(self.snapshot())
        self.store.update_item(self.item()["id"], {"watch": False, "target_fen": 9000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000)]))
        self.assertEqual(self.item()["price_fen"], 8000)
        self.assertFalse(self.store.build_report()["alerts"])

    def test_unwatch_cancels_pending_alerts_without_losing_price_history(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000)]))
        self.assertEqual(len(self.store.build_report()["alerts"]), 1)
        item_id = self.item()["id"]
        self.store.update_item(item_id, {"watch": False})
        self.assertFalse(self.store.build_report()["alerts"])
        self.store.update_item(item_id, {"watch": True})
        self.assertFalse(self.store.build_report()["alerts"])
        self.assertEqual(len(self.store.history(item_id)), 2)

    def test_target_price_is_bound_to_the_context_where_it_was_set(self):
        self.store.ingest(self.snapshot())
        updated = self.store.update_item(self.item()["id"], {"target_fen": 9000})
        original = {"quantity": 1, "region_key": "济南", "price_kind": "cart_display"}
        self.assertEqual(updated["target_context"], original)
        self.assertTrue(updated["target_context_matches"])
        for changes in ({"quantity": 2}, {"region_key": "青岛"}, {"price_kind": "member_display"}):
            with self.subTest(changes=changes):
                self.advance(minutes=1)
                result = self.store.ingest(self.snapshot([self.row(8000, **changes)]))
                self.assertEqual(result["alerts_created"], 0)
                self.assertFalse(self.item()["target_context_matches"])
                self.assertEqual(self.item()["target_context"], original)
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8500)]))
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")
        self.assertTrue(self.item()["target_context_matches"])

    def test_taobao_coupon_price_keeps_a_separate_purchase_context(self):
        def taobao_snapshot(row):
            return self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm")

        base = self.row(4200, url="https://item.taobao.com/item.htm?id=123456")
        self.assertEqual(self.store.ingest(taobao_snapshot(base))["accepted"], 1)
        item_id = self.item()["id"]
        self.store.update_item(item_id, {"target_fen": 4000})
        self.advance(minutes=1)
        coupon = base | {"price_fen": 3690, "price_kind": "coupon_estimate",
                         "price_text": "券后价 ￥36.9", "promotion_text": "购物车券后价"}
        result = self.store.ingest(taobao_snapshot(coupon))
        self.assertEqual((result["accepted"], result["alerts_created"]), (1, 0))
        self.assertEqual(self.item()["id"], item_id)
        self.assertEqual(self.item()["price_kind"], "coupon_estimate")
        self.assertIsNone(self.item()["previous_price_fen"])
        self.assertFalse(self.item()["target_context_matches"])
        self.advance(minutes=1)
        subsidy = coupon | {"price_fen": 3550, "price_text": "补贴券后 ￥35.5", "promotion_text": "购物车补贴券后"}
        self.assertEqual(self.store.ingest(taobao_snapshot(subsidy))["accepted"], 1)
        self.assertEqual(self.item()["promotion_text"], "购物车补贴券后")
        self.advance(minutes=1)
        flash_sale = coupon | {"price_fen": 2990, "price_text": "秒杀券后 ￥29.90", "promotion_text": "购物车秒杀券后"}
        self.assertEqual(self.store.ingest(taobao_snapshot(flash_sale))["accepted"], 1)
        self.assertEqual((self.item()["price_fen"], self.item()["price_kind"], self.item()["promotion_text"]),
                         (2990, "coupon_estimate", "购物车秒杀券后"))
        self.assertEqual(self.store.ingest(taobao_snapshot(flash_sale | {"price_text": "秒杀券后 ￥29.90—39.90"}))["rejected"], 1)

    def test_setting_same_target_in_new_context_explicitly_rebinds_it(self):
        self.store.ingest(self.snapshot())
        item_id = self.item()["id"]
        self.store.update_item(item_id, {"target_fen": 9000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000, quantity=2)]))
        self.assertFalse(self.store.build_report()["alerts"])
        updated = self.store.update_item(item_id, {"target_fen": 9000})
        self.assertEqual(updated["target_context"]["quantity"], 2)
        self.assertTrue(updated["target_context_matches"])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000, quantity=2)]))
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")

    def test_removing_and_restoring_target_rearms_only_a_fresh_observation(self):
        self.store.ingest(self.snapshot())
        item_id = self.item()["id"]
        self.store.update_item(item_id, {"target_fen": 11000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot())
        self.assertEqual(len(self.store.build_report()["alerts"]), 1)
        self.store.update_item(item_id, {"target_fen": None})
        self.assertFalse(self.store.build_report()["alerts"])
        self.store.update_item(item_id, {"target_fen": 11000})
        self.assertFalse(self.store.build_report()["alerts"])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot())
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")

    def test_rewatch_rearms_target_without_replaying_cancelled_notifications(self):
        self.store.ingest(self.snapshot())
        item_id = self.item()["id"]
        self.store.update_item(item_id, {"target_fen": 11000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot())
        self.store.update_item(item_id, {"watch": False})
        self.store.update_item(item_id, {"watch": True})
        self.assertFalse(self.store.build_report()["alerts"])
        self.advance(minutes=1)
        self.store.ingest(self.snapshot())
        self.assertEqual(self.store.build_report()["alerts"][0]["type"], "target_reached")

    def test_target_does_not_apply_retroactively_to_a_delayed_observation(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=2)
        self.store.update_item(self.item()["id"], {"target_fen": 9000})
        delayed = (self.now - timedelta(minutes=1)).isoformat()
        self.store.ingest(self.snapshot([self.row(8000)], captured_at=delayed))
        alerts = self.store.build_report()["alerts"]
        self.assertFalse(any(event["type"] == "target_reached" for event in alerts))
        self.assertTrue(all(event["target_fen"] is None for event in alerts))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000)]))
        self.assertTrue(any(event["type"] == "target_reached" for event in self.store.build_report()["alerts"]))

    def test_price_drop_in_other_context_does_not_carry_an_unrelated_target(self):
        self.store.ingest(self.snapshot())
        self.store.update_item(self.item()["id"], {"target_fen": 9000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(10000, quantity=2)]))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000, quantity=2)]))
        event = self.store.build_report()["alerts"][0]
        self.assertEqual(event["type"], "new_low")
        self.assertIsNone(event["target_fen"])

    def test_run_id_exact_retry_is_idempotent(self):
        payload = self.snapshot()
        first = self.store.ingest(payload)
        second = self.store.ingest(copy.deepcopy(payload))
        self.assertFalse(first["duplicate"])
        self.assertTrue(second["duplicate"])
        self.assertEqual(len(self.store.history(self.item()["id"])), 1)
        self.assertEqual(self.store.build_report()["summary"]["scans_in_period"], 1)
        changed = copy.deepcopy(payload)
        changed["items"][0]["title"] = "不同内容"
        with self.assertRaisesRegex(ValueError, "different payload"):
            self.store.ingest(changed)
        self.assertEqual(self.item()["title"], "测试商品")

    def test_key_order_is_not_a_different_payload(self):
        payload = self.snapshot()
        self.store.ingest(payload)
        reordered = dict(reversed(list(payload.items())))
        self.assertTrue(self.store.ingest(reordered)["duplicate"])

    def test_old_observation_preserved_without_overwrite_or_alert(self):
        self.store.ingest(self.snapshot())
        latest = self.item()["last_seen"]
        old_time = (self.now - timedelta(hours=1)).isoformat()
        result = self.store.ingest(self.snapshot([self.row(5000)], captured_at=old_time))
        self.assertEqual(result["alerts_created"], 0)
        item = self.item()
        self.assertEqual(item["price_fen"], 10000)
        self.assertEqual(item["last_seen"], latest)
        self.assertEqual(item["monitor_low_fen"], 5000)
        self.assertEqual(len(self.store.history(item["id"])), 2)

    def test_conflicting_price_same_timestamp_is_rejected(self):
        self.store.ingest(self.snapshot())
        result = self.store.ingest(self.snapshot([self.row(5000)]))
        self.assertEqual((result["accepted"], result["rejected"], result["status"]), (0, 1, "partial"))
        self.assertEqual(self.item()["price_fen"], 10000)

    def test_conflicting_historical_timestamp_cannot_poison_the_recorded_low(self):
        first_time = self.now.isoformat()
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9000)]))
        self.advance(minutes=1)
        result = self.store.ingest(self.snapshot([self.row(100)], captured_at=first_time))
        self.assertEqual((result["accepted"], result["rejected"]), (0, 1))
        self.assertEqual(self.item()["monitor_low_fen"], 9000)
        self.assertEqual(len(self.store.history(self.item()["id"])), 2)

    def test_quantity_region_and_price_kind_do_not_mix(self):
        self.store.ingest(self.snapshot([self.row(10000)]))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(5000, quantity=2)]))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(4000, region_key="青岛")]))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(3000, price_kind="member_display")]))
        self.assertEqual(len(self.store.list_items()), 1)
        self.assertFalse(self.store.build_report()["alerts"])
        self.assertEqual(self.item()["monitor_low_fen"], 3000)
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9000)]))
        event = self.store.build_report()["alerts"][0]
        self.assertEqual(event["previous_price_fen"], 10000)
        self.assertEqual(event["context"], {"quantity": 1, "region_key": "济南", "price_kind": "cart_display"})

    def test_accounts_remain_separate(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(5000)], account_key="other"))
        self.assertEqual(len(self.store.list_items()), 2)
        self.assertFalse(self.store.build_report()["alerts"])

    def test_taobao_requires_and_preserves_variant_identity(self):
        def tb(spec):
            return self.row(sku_id="", spec_text=spec, url="https://item.taobao.com/item.htm?id=123456")
        value = self.snapshot([tb("")], platform="taobao", source_url="https://cart.taobao.com/cart.htm")
        self.assertEqual(self.store.ingest(value)["rejected"], 1)
        self.assertFalse(self.store.list_items())
        self.store.ingest(self.snapshot([tb("红色 M码")], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([tb("蓝色 M码")], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.assertEqual(len(self.store.list_items()), 2)

    def test_taobao_sku_url_must_match_and_queries_are_canonicalized(self):
        row = self.row(sku_id="99999", url="https://detail.tmall.com/item.htm?id=123456&skuId=99999&tracking=private")
        result = self.store.ingest(self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.assertEqual(result["accepted"], 1)
        self.assertEqual(self.item()["url"], "https://detail.tmall.com/item.htm?id=123456&skuId=99999")
        row["url"] = "https://detail.tmall.com/item.htm?id=123456&skuId=123"
        self.assertEqual(self.store.ingest(self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))["rejected"], 1)

    def test_taobao_unlisted_variant_and_subsidy_store_without_merging_other_variants(self):
        row = self.row(47896, sku_id="", spec_text="", url="https://item.taobao.com/item.htm?id=123456",
                       price_kind="coupon_estimate", price_text="政府补贴后约 ￥478.96", promotion_text="政府补贴后约（适用时）")
        row["variant_unlisted"] = True

        def ingest(*rows):
            return self.store.ingest(self.snapshot(list(rows), platform="taobao", source_url="https://cart.taobao.com/cart.htm"))

        self.assertEqual(ingest(row)["accepted"], 1)
        first = self.item()
        self.assertEqual((first["price_fen"], first["sku_id"], first["spec_text"]), (47896, "", ""))
        self.assertIn("补贴后约", first["promotion_text"])
        listed = row | {"variant_unlisted": False, "spec_text": "旗舰版"}
        result = ingest(row, listed)
        self.assertEqual((result["accepted"], result["rejected"]), (1, 1))
        self.assertEqual(len(self.store.list_items()), 2)
        self.assertEqual(ingest(row | {"price_text": "政府补贴后约 ￥478.96—599"})["rejected"], 1)

    def test_availability_audit_is_retained_per_scan_without_creating_prices(self):
        flags = [
            {"position": 2, "reason": "已售罄", "product_id": "98", "sku_id": "3"},
            {"position": 3, "reason": "invalid_price_read_only", "product_id": "", "sku_id": "",
             "controls": {"checkbox": "disabled", "quantity": "readonly", "price": "marked_invalid"}},
        ]
        frame = {"matched_rows": 3, "rows": flags}
        audit = {"first": frame, "second": frame}
        valid = self.row(url="https://item.taobao.com/item.htm?id=123456")
        scan = self.snapshot([valid], platform="taobao", status="partial", coverage="unknown", expected_count=None,
            source_url="https://cart.taobao.com/cart.htm", availability_audit=audit)
        job = self.store.enqueue_job("taobao")
        self.assertEqual(self.store.claim_job("worker")["id"], job["id"])
        result = self.store.finish_job(job["id"], scan)
        self.assertEqual((result["accepted"], result["rejected"], result["availability_audit"]), (1, 0, audit))
        self.assertEqual(len(self.store.list_items()), 1)
        self.assertEqual(self.store.ingest(scan)["availability_audit"], audit)
        report_job = self.store.build_report()["collection"]["latest_job_by_platform"]["taobao"]
        self.assertNotIn("availability_audit", report_job["result"])
        invalid = {"first": {"matched_rows": 3, "rows": [flags[0], flags[0]]}, "second": frame}
        with self.assertRaisesRegex(ValueError, "duplicate row position"):
            self.store.ingest(scan | {"availability_audit": invalid})
        invalid_flags = [flags[0], flags[1] | {"controls": flags[1]["controls"] | {"price": "<html>"}}]
        with self.assertRaisesRegex(ValueError, "invalid control states"):
            self.store.ingest(scan | {"availability_audit": audit | {"second": frame | {"rows": invalid_flags}}})

    def test_complete_taobao_coverage_requires_disjoint_stable_row_positions(self):
        sold_out = {"position": 2, "reason": "已售罄", "product_id": "98", "sku_id": ""}
        frame = {"matched_rows": 3, "rows": [sold_out]}
        first = self.row(url="https://item.taobao.com/item.htm?id=123456", cart_position=1)
        last = self.row(product_id="123457", url="https://item.taobao.com/item.htm?id=123457", cart_position=3)

        def ingest(second_row, second_frame):
            return self.store.ingest(self.snapshot([first, second_row], platform="taobao", expected_count=3,
                source_url="https://cart.taobao.com/cart.htm", availability_audit={"first": frame, "second": second_frame}))

        valid = ingest(last, frame)
        self.assertEqual((valid["status"], valid["coverage"], valid["accepted"], valid["errors"]), ("ok", "complete", 2, []))
        report_scan = self.store.build_report()["collection"]["latest_by_platform"]["taobao"]
        self.assertEqual((report_scan["coverage"], report_scan["expected_count"]), ("complete", 3))
        self.assertEqual((report_scan["covered_rows"], report_scan["accepted"], report_scan["confirmed_unavailable"]), (3, 2, 1))
        operational_scan = self.store.operational_summary()["latest_scans"]["taobao"]
        self.assertEqual((operational_scan["covered_rows"], operational_scan["confirmed_unavailable"]), (3, 1))
        self.assertEqual(len(self.store.list_items()), 2)
        different = {"matched_rows": 3, "rows": [sold_out | {"reason": "已下架"}]}
        for second_row, second_frame in [(last | {"cart_position": 2}, frame), (last | {"cart_position": 1}, frame),
                                         (last | {"cart_position": 4}, frame), (last | {"cart_position": None}, frame),
                                         (last, different)]:
            result = ingest(second_row, second_frame)
            self.assertEqual((result["status"], result["coverage"], result["accepted"]), ("partial", "partial", 2))

    def test_jd_redirect_coverage_and_promotion_context(self):
        unavailable = {"position": 2, "reason": "商品补货中", "product_id": "554", "sku_id": "554",
                       "controls": {"checkbox": "disabled", "quantity": "missing", "price": "missing"}}
        frame = {"matched_rows": 2, "rows": [unavailable]}
        row = self.row(cart_position=1, price_kind="jd_plus_estimate", price_text="PLUS到手价 ¥100")
        result = self.store.ingest(self.snapshot([row], expected_count=2, source_url="https://cart.jd.hk/cart_index",
            availability_audit={"first": frame, "second": frame}))
        self.assertEqual((result["coverage"], result["accepted"], result["rejected"]), ("complete", 1, 0))
        scan = self.store.operational_summary()["latest_scans"]["jd"]
        self.assertEqual((scan["covered_rows"], scan["confirmed_unavailable"]), (2, 1))
        self.now += timedelta(hours=1)
        newcomer = row | {"price_kind": "jd_newcomer_estimate", "price_text": "新人到手价 ¥80", "price_fen": 8000}
        self.assertEqual(self.store.ingest(self.snapshot([newcomer]))["accepted"], 1)
        self.assertIsNone(self.item()["previous_price_fen"])
        self.assertEqual(self.store.ingest(self.snapshot([newcomer | {"price_text": "PLUS到手价 ¥80"}]))["rejected"], 1)
        with self.assertRaisesRegex(ValueError, "cart URL"):
            self.store.ingest(self.snapshot([newcomer], source_url="https://cart.jd.hk.example.invalid/cart_index"))

    def test_jd_lv1_member_price_is_separate_from_newcomer_and_generic_member_price(self):
        newcomer = self.row(15500, price_kind="jd_newcomer_estimate", price_text="新人到手价 ¥155")
        self.assertEqual(self.store.ingest(self.snapshot([newcomer]))["accepted"], 1)
        self.advance(hours=1)
        member = self.row(14900, price_kind="jd_member_estimate", price_text="会员到手价 ¥149")
        self.assertEqual(self.store.ingest(self.snapshot([member]))["accepted"], 1)
        self.advance(hours=1)
        lv1 = self.row(14400, price_kind="jd_lv1_member_estimate", price_text="Lv1会员到手价 ¥144")
        outcome = self.store.ingest(self.snapshot([lv1]))
        self.assertEqual((outcome["accepted"], outcome["alerts_created"]), (1, 0))
        self.assertIsNone(self.item()["previous_price_fen"])
        self.store.update_item(self.item()["id"], {"priority": True})
        self.assertIn("Lv1 会员到手预估价", render_markdown(self.store.build_report()))
        wrong_label = lv1 | {"price_text": "Lv2会员到手价 ¥144"}
        self.assertEqual(self.store.ingest(self.snapshot([wrong_label]))["rejected"], 1)

    def test_jd_flash_sale_price_has_its_own_history_and_requires_its_exact_label(self):
        self.assertEqual(self.store.ingest(self.snapshot([self.row(39900)]))["accepted"], 1)
        self.advance(hours=1)
        flash = self.row(32900, price_kind="jd_flash_sale_display", price_text="秒杀价 ￥329.00")
        result = self.store.ingest(self.snapshot([flash]))
        self.assertEqual((result["accepted"], result["alerts_created"]), (1, 0))
        self.assertIsNone(self.item()["previous_price_fen"])
        self.store.update_item(self.item()["id"], {"priority": True})
        self.assertIn("秒杀价", render_markdown(self.store.build_report()))
        self.assertEqual(self.store.ingest(self.snapshot([flash | {"price_text": "到手价 ¥329"}]))["rejected"], 1)

    def test_unconfirmed_price_labels_stay_in_the_local_scan_result(self):
        label = "开门红超值到手价"
        scan = self.snapshot([], platform="taobao", status="partial", coverage="unknown", expected_count=None,
            source_url="https://cart.taobao.com/cart.htm", price_label_samples=[label, label])
        job = self.store.enqueue_job("taobao")
        self.store.claim_job("worker")
        result = self.store.finish_job(job["id"], scan)
        self.assertEqual(result["price_label_samples"], [label])
        self.assertEqual(result["accepted"], 0)
        self.assertEqual(self.store.list_items(), [])
        self.assertEqual(self.store.ingest(scan)["price_label_samples"], [label])
        report_job = self.store.build_report()["collection"]["latest_job_by_platform"]["taobao"]
        self.assertNotIn("price_label_samples", report_job["result"])
        with self.assertRaisesRegex(ValueError, "price_label"):
            self.store.ingest(scan | {"price_label_samples": ["券后价" * 9]})

    def test_cart_position_survives_partial_and_older_scans(self):
        def observe(position, stamp=None):
            row = self.row(url="https://item.taobao.com/item.htm?id=123456")
            if position is not None:
                row["cart_position"] = position
            return self.store.ingest(self.snapshot([row], platform="taobao",
                source_url="https://cart.taobao.com/cart.htm", captured_at=(stamp or self.now).isoformat()))

        first = self.now
        self.assertEqual(observe(4)["accepted"], 1)
        self.advance(minutes=2)
        self.assertEqual(observe(None)["accepted"], 1)
        self.assertEqual(observe(10, first-timedelta(minutes=1))["accepted"], 1)
        self.assertEqual((self.item()["cart_position"], self.item()["cart_order_at"]), (4, first.isoformat().replace("+00:00", ".000000Z")))
        self.advance(minutes=1)
        self.assertEqual(observe(2)["accepted"], 1)
        self.assertEqual(self.item()["cart_position"], 2)

    def test_acceptance_change_cancels_leased_job_without_altering_website_backoff(self):
        def cancellation():
            return self.snapshot([], platform="taobao", source_url="https://cart.taobao.com/cart.htm",
                status="failed", coverage="unknown", expected_count=None, local_cancellation="acceptance_changed")

        job = self.store.enqueue_job("taobao")
        self.store.claim_job("worker")
        snapshot = cancellation()
        with self.assertRaisesRegex(ValueError, "requires a leased job"):
            self.store.ingest(snapshot)
        result = self.store.finish_job(job["id"], snapshot)
        self.assertTrue(result["cancelled"])
        self.assertTrue(self.store.finish_job(job["id"], snapshot)["duplicate"])
        self.assertIsNone(self.store.build_report()["collection"]["latest_by_platform"]["taobao"])
        self.assertTrue(self.store.safety_status()["taobao"]["can_scan_manually"])

        job = self.store.enqueue_job("taobao")
        self.store.claim_job("worker")
        guard = self.store.safety_signal("taobao", job["id"], "test-signal", "rate_limited", 7200)
        self.assertTrue(self.store.finish_job(job["id"], cancellation())["cancelled"])
        after = self.store.safety_status()["taobao"]
        self.assertEqual(after["next_allowed_at"], guard["next_allowed_at"])
        self.assertFalse(after["can_scan_manually"])

    def test_closed_cart_tab_allows_manual_retry_but_preserves_real_site_backoff(self):
        self.store.collection_limits["min_gap_seconds"] = 900
        scheduled = self.store.enqueue_job("jd", reason="scheduled")
        self.store.claim_job("worker")
        cancelled = self.snapshot([], status="failed", coverage="unknown", expected_count=None,
                                  local_cancellation="tab_closed", errors=["采集标签已关闭"])
        outcome = self.store.finish_job(scheduled["id"], cancelled)
        self.assertEqual((outcome["cancelled"], outcome["local_cancellation"], outcome["accepted"]),
                         (True, "tab_closed", 0))
        self.assertTrue(self.store.finish_job(scheduled["id"], cancelled)["duplicate"])
        automatic = self.store.safety_status()["jd"]
        self.assertEqual((automatic["can_scan"], automatic["can_scan_manually"], automatic["failures"]),
                         (False, True, 0))
        self.assertEqual(self.store.list_items(), [])

        manual = self.store.enqueue_job("jd", reason="manual")
        self.store.claim_job("worker")
        guard = self.store.safety_signal("jd", manual["id"], "jd-real-verification", "verification_required")
        second = self.snapshot([], status="failed", coverage="unknown", expected_count=None,
                               local_cancellation="tab_closed", errors=["采集标签已关闭"])
        self.store.finish_job(manual["id"], second)
        after = self.store.safety_status()["jd"]
        self.assertEqual(after, guard)
        self.assertTrue(after["manual_hold"])
        self.assertFalse(after["can_scan_manually"])

    def test_taobao_empty_variant_labels_are_not_trusted_specifications(self):
        for spec in ("商品规格", "颜色：", "颜色：；尺码：", "请选择颜色", "SKU", "未知"):
            with self.subTest(spec=spec):
                row = self.row(sku_id="", spec_text=spec, url="https://item.taobao.com/item.htm?id=123456")
                result = self.store.ingest(self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
                self.assertEqual(result["accepted"], 0)
        self.assertFalse(self.store.list_items())

    def test_taobao_conflicting_sku_query_aliases_are_rejected(self):
        row = self.row(sku_id="99999", url="https://detail.tmall.com/item.htm?id=123456&skuId=99999&sku_id=88888")
        result = self.store.ingest(self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.assertEqual(result["accepted"], 0)
        row["url"] = "https://detail.tmall.com/item.htm?id=123456&skuId=99999&sku_id=99999"
        result = self.store.ingest(self.snapshot([row], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.assertEqual(result["accepted"], 1)

    def test_empty_partial_and_failed_scans_never_delete_or_zero(self):
        self.store.ingest(self.snapshot())
        before = self.item()
        self.advance(hours=1)
        self.store.ingest(self.snapshot([], status="partial", coverage="partial", expected_count=50))
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(5000)], status="needs_login", coverage="unknown"))
        after = self.item()
        self.assertIs(before["seen_in_latest_scan"], True)
        self.assertIs(after["seen_in_latest_scan"], False)
        for hours in ("24", "48"):
            old_window, new_window = before["price_windows"][hours], after["price_windows"][hours]
            for boundary in ("start", "end"):
                old_time = datetime.fromisoformat(old_window[boundary].replace("Z", "+00:00"))
                new_time = datetime.fromisoformat(new_window[boundary].replace("Z", "+00:00"))
                self.assertEqual(new_time - old_time, timedelta(hours=1, minutes=1))
            self.assertEqual(
                {key: value for key, value in new_window.items() if key not in {"start", "end"}},
                {key: value for key, value in old_window.items() if key not in {"start", "end"}},
            )
        self.assertEqual(
            {key: value for key, value in after.items() if key not in {"seen_in_latest_scan", "price_windows"}},
            {key: value for key, value in before.items() if key not in {"seen_in_latest_scan", "price_windows"}},
        )
        report = self.store.build_report()
        self.assertEqual(report["collection"]["latest_by_platform"]["jd"]["status"], "needs_login")
        self.assertEqual(report["collection"]["failed_scans"], 1)
        self.assertEqual(report["collection"]["partial_scans"], 1)
        self.assertFalse(report["alerts"])

    def test_false_complete_is_downgraded_when_count_or_row_validation_disagrees(self):
        result = self.store.ingest(self.snapshot(expected_count=10))
        self.assertEqual((result["status"], result["coverage"]), ("partial", "partial"))
        report = self.store.build_report()
        self.assertEqual(report["collection"]["latest_by_platform"]["jd"]["expected_count"], 10)
        self.assertTrue(report["collection"]["notes"])

    def test_ambiguous_amounts_are_not_low_price_signals(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        for text in ("¥1–¥100", "¥1-100", "¥1起", "定金 ¥1", "每期 ¥1", "¥1/月", "约¥1", "¥1 合计", "¥1.000", "¥1.00 ¥100.00"):
            with self.subTest(text=text):
                result = self.store.ingest(self.snapshot([self.row(100, price_text=text)]))
                self.assertEqual((result["accepted"], result["rejected"]), (0, 1))
        self.assertEqual(self.item()["price_fen"], 10000)
        self.assertFalse(self.store.build_report()["alerts"])

    def test_integer_money_and_price_text_consistency(self):
        for changes in ({"price_fen": True}, {"price_fen": 99.99}, {"price_fen": 0},
                        {"price_fen": -1}, {"price_text": "¥99.00"}, {"quantity": True},
                        {"quantity": 0}, {"confidence": "low"}, {"price_kind": "deposit"}):
            with self.subTest(changes=changes):
                self.assertEqual(self.store.ingest(self.snapshot([self.row(**changes)]))["accepted"], 0)
        self.assertFalse(self.store.list_items())

    def test_currency_and_thousands_separator_are_parsed_exactly(self):
        result = self.store.ingest(self.snapshot([self.row(123456, price_text="单价：￥1,234.56")]))
        self.assertEqual(result["accepted"], 1)
        self.assertEqual(self.item()["price_fen"], 123456)

    def test_arbitrary_urls_wrong_platform_and_wrong_ids_are_rejected(self):
        bad_urls = ["http://item.jd.com/123456.html", "https://item.jd.com.evil.example/123456.html",
                    "https://item.jd.com@evil.example/123456.html", "file:///etc/passwd",
                    "https://127.0.0.1/123456.html", "https://item.jd.com/654321.html",
                    "https://item.jd.com:8766/123456.html", "https://item.taobao.com/item.htm?id=123456"]
        for value in bad_urls:
            with self.subTest(url=value):
                self.assertEqual(self.store.ingest(self.snapshot([self.row(url=value)]))["accepted"], 0)
        with self.assertRaises(ValueError):
            self.store.ingest(self.snapshot(source_url="https://cart.taobao.com/cart.htm"))
        self.assertFalse(self.store.list_items())

    def test_unknown_snapshot_data_and_future_time_are_rejected(self):
        with self.assertRaises(ValueError):
            self.store.ingest(self.snapshot(cookie="secret"))
        with self.assertRaises(ValueError):
            self.store.ingest(self.snapshot(captured_at=(self.now + timedelta(minutes=6)).isoformat()))
        with self.assertRaises(ValueError):
            self.store.ingest(self.snapshot(captured_at="2026-11-03T04:00:00"))
        with self.assertRaises(ValueError):
            self.store.ingest(self.snapshot(schema_version=True))

    def test_conflicting_duplicate_rows_reject_entire_group(self):
        result = self.store.ingest(self.snapshot([self.row(), self.row(5000)]))
        self.assertEqual((result["accepted"], result["rejected"], result["coverage"]), (0, 2, "partial"))
        self.assertFalse(self.store.list_items())

    def test_low_first_duplicate_cannot_emit_a_false_alert(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        result = self.store.ingest(self.snapshot([self.row(100), self.row(100), self.row(10000), self.row(10000)]))
        self.assertEqual((result["accepted"], result["rejected"]), (0, 4))
        self.assertFalse(self.store.build_report()["alerts"])
        self.assertEqual(self.item()["price_fen"], 10000)

    def test_identical_duplicate_rows_are_one_observation(self):
        result = self.store.ingest(self.snapshot([self.row(), self.row()], expected_count=1))
        self.assertEqual((result["accepted"], result["rejected"], result["coverage"]), (1, 0, "complete"))
        self.assertEqual(len(self.store.history(self.item()["id"])), 1)

    def test_alerts_stay_pending_across_periods_until_explicit_ack(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(9000)]))
        event_id = self.store.build_report()["alerts"][0]["id"]
        self.advance(days=2)
        report = self.store.build_report(24)
        self.assertEqual(report["summary"]["scans_in_period"], 0)
        self.assertEqual(report["summary"]["stale_items"], 1)
        self.assertEqual(len(report["alerts"]), 1)
        self.assertEqual(self.store.ack_alerts([event_id, event_id, "missing"]), 1)
        self.assertEqual(self.store.ack_alerts([event_id]), 0)
        self.assertFalse(self.store.build_report()["alerts"])

    def test_jobs_deduplicate_and_expired_pending_jobs_do_not_replay(self):
        first = self.store.enqueue_job("jd")
        self.assertEqual(first["id"], self.store.enqueue_job("jd")["id"])
        self.advance(minutes=16)
        self.assertIsNone(self.store.claim_job("worker"))
        self.assertEqual(self.store.list_jobs()[0]["status"], "expired")
        replacement = self.store.enqueue_job("jd")
        self.assertNotEqual(first["id"], replacement["id"])
        self.assertEqual(self.store.claim_job("worker")["id"], replacement["id"])

    def test_disabling_scheduled_scans_cancels_only_pending_scheduled_jobs(self):
        scheduled = self.store.enqueue_job("jd", reason="scheduled")
        manual = self.store.enqueue_job("taobao", reason="manual")
        self.assertEqual(self.store.cancel_pending_scheduled(["jd", "taobao"]), 1)
        jobs = {job["id"]: job for job in self.store.list_jobs()}
        self.assertEqual(jobs[scheduled["id"]]["status"], "failed")
        self.assertIs(jobs[scheduled["id"]]["result"]["cancelled"], True)
        self.assertIn("禁用", jobs[scheduled["id"]]["result"]["message"])
        self.assertEqual(jobs[manual["id"]]["status"], "pending")
        self.assertEqual(self.store.claim_job("worker")["id"], manual["id"])
        self.store.finish_job(manual["id"], self.snapshot([], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        running = self.store.enqueue_job("jd", reason="scheduled")
        self.assertEqual(self.store.claim_job("worker-2")["id"], running["id"])
        self.assertEqual(self.store.cancel_pending_scheduled(["jd", "taobao"]), 0)
        self.assertEqual(self.store.cancel_pending_scheduled([]), 0)
        with self.assertRaises(ValueError):
            self.store.cancel_pending_scheduled(["other"])

    def test_manual_scan_upgrades_existing_pending_scheduled_job(self):
        scheduled = self.store.enqueue_job("jd", reason="scheduled")
        requested = self.store.enqueue_job("jd", reason="manual")
        self.assertEqual(requested["id"], scheduled["id"])
        self.assertEqual(requested["reason"], "manual")
        self.assertEqual(self.store.cancel_pending_scheduled(["jd"]), 0)
        self.assertEqual(self.store.claim_job("worker")["id"], scheduled["id"])
        self.store.finish_job(scheduled["id"], self.snapshot())
        running = self.store.enqueue_job("taobao", reason="scheduled")
        self.store.claim_job("worker-2")
        self.assertEqual(self.store.enqueue_job("taobao", reason="manual")["reason"], "scheduled")
        self.assertEqual(self.store.list_jobs()[0]["id"], running["id"])

    def test_claim_retries_keep_one_lease_without_extension(self):
        self.store.enqueue_job("jd")
        self.store.enqueue_job("taobao")
        first = self.store.claim_job("worker")
        self.advance(seconds=30)
        second = self.store.claim_job("worker")
        self.assertEqual((first["id"], first["lease_until"]), (second["id"], second["lease_until"]))
        other = self.store.claim_job("worker-2")
        self.assertIsNone(other)  # v0.2: all browser workers/platforms serialize collection.

    def test_job_result_requires_live_lease_and_matching_platform(self):
        job = self.store.enqueue_job("jd")
        with self.assertRaisesRegex(ValueError, "live lease"):
            self.store.finish_job(job["id"], self.snapshot())
        self.store.claim_job("worker")
        with self.assertRaisesRegex(ValueError, "platforms"):
            self.store.finish_job(job["id"], self.snapshot([], platform="taobao", source_url="https://cart.taobao.com/cart.htm"))
        self.advance(seconds=181)
        with self.assertRaisesRegex(ValueError, "expired"):
            self.store.finish_job(job["id"], self.snapshot())
        self.assertFalse(self.store.list_items())

    def test_successful_job_result_retries_are_idempotent_even_after_lease_time(self):
        job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        payload = self.snapshot()
        self.assertFalse(self.store.finish_job(job["id"], payload)["duplicate"])
        self.advance(minutes=10)
        self.assertTrue(self.store.finish_job(job["id"], payload)["duplicate"])
        self.assertEqual(len(self.store.history(self.item()["id"])), 1)
        changed = copy.deepcopy(payload)
        changed["items"][0]["title"] = "changed"
        with self.assertRaises(ValueError):
            self.store.finish_job(job["id"], changed)
        with self.assertRaises(ValueError):
            self.store.finish_job(job["id"], self.snapshot())

    def test_old_snapshot_cannot_fulfil_new_job_but_can_be_archived(self):
        old_payload = self.snapshot()
        self.advance(minutes=20)
        job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        with self.assertRaisesRegex(ValueError, "predates"):
            self.store.finish_job(job["id"], old_payload)
        self.assertFalse(self.store.list_items())
        self.assertEqual(self.store.ingest(old_payload)["accepted"], 1)
        self.assertEqual(self.store.list_jobs()[0]["status"], "running")

    def test_snapshot_clock_skew_within_five_seconds_is_allowed(self):
        job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        payload = self.snapshot(captured_at=(self.now - timedelta(seconds=4)).isoformat())
        self.assertEqual(self.store.finish_job(job["id"], payload)["accepted"], 1)

    def test_snapshot_must_follow_claim_time_not_only_enqueue_time(self):
        job = self.store.enqueue_job("jd")
        self.advance(minutes=1)
        old_payload = self.snapshot()
        self.advance(minutes=9)
        self.store.claim_job("worker")
        with self.assertRaisesRegex(ValueError, "predates"):
            self.store.finish_job(job["id"], old_payload)
        self.assertFalse(self.store.list_items())

    def test_one_snapshot_cannot_complete_two_jobs_even_within_clock_skew_allowance(self):
        first_job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        payload = self.snapshot()
        self.store.finish_job(first_job["id"], payload)
        next_job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        with self.assertRaisesRegex(ValueError, "another job"):
            self.store.finish_job(next_job["id"], payload)
        self.assertEqual(self.store.list_jobs()[0]["status"], "running")

    def test_wrong_enum_types_are_validation_errors(self):
        for fields in ({"platform": []}, {"status": {}}, {"coverage": []}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.store.ingest(self.snapshot(**fields))
        self.assertEqual(self.store.ingest(self.snapshot([self.row(price_kind={})]))["rejected"], 1)

    def test_failed_scan_finishes_job_but_does_not_create_products(self):
        job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        payload = self.snapshot([], status="verification_required", coverage="unknown")
        self.store.finish_job(job["id"], payload)
        self.assertEqual(self.store.list_jobs()[0]["status"], "failed")
        self.assertTrue(self.store.finish_job(job["id"], payload)["duplicate"])
        self.assertFalse(self.store.list_items())

    def test_concurrent_same_payload_ingests_only_once(self):
        payload = self.snapshot()
        barrier = threading.Barrier(8)
        def send(_):
            barrier.wait()
            return self.store.ingest(copy.deepcopy(payload))
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(send, range(8)))
        self.assertEqual(sum(not value["duplicate"] for value in results), 1)
        self.assertEqual(len(self.store.history(self.item()["id"])), 1)

    def test_concurrent_job_claims_cannot_share_a_lease(self):
        self.store.enqueue_job("jd")
        barrier = threading.Barrier(8)
        def claim(index):
            barrier.wait()
            return self.store.claim_job(f"worker-{index}")
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(claim, range(8)))
        self.assertEqual(sum(value is not None for value in results), 1)

    def test_database_survives_reopening_and_reports_have_no_secret_fields(self):
        self.store.ingest(self.snapshot())
        reopened = Store(self.db)
        self.assertEqual(reopened.list_items(), self.store.list_items())
        report = reopened.build_report()
        self.assertEqual(set(report), {"schema_version", "generated_at", "period_hours", "items", "alerts", "summary", "collection", "limitations", "trends", "focus", "safety"})
        self.assertNotIn("token", str(report))

    def test_heartbeat_and_honest_empty_report(self):
        report = self.store.build_report()
        self.assertTrue(report["collection"]["extension_stale"])
        self.assertIsNone(report["collection"]["latest_by_platform"]["jd"])
        self.store.heartbeat("worker")
        self.assertFalse(self.store.build_report()["collection"]["extension_stale"])
        self.advance(minutes=11)
        self.assertTrue(self.store.build_report()["collection"]["extension_stale"])

    def test_report_surfaces_expired_jobs_without_mutating_the_database(self):
        self.store.ingest(self.snapshot())
        job = self.store.enqueue_job("jd")
        self.store.claim_job("worker")
        self.advance(seconds=181)
        report = self.store.build_report()
        self.assertEqual(report["collection"]["latest_job_by_platform"]["jd"]["status"], "expired")
        self.assertEqual(report["collection"]["expired_jobs"], 1)
        self.assertTrue(any("过期" in text for text in report["collection"]["notes"]))
        with closing(sqlite3.connect(self.db)) as connection, connection:
            self.assertEqual(connection.execute("SELECT status FROM jobs WHERE id=?", (job["id"],)).fetchone()[0], "running")
        self.assertIn("任务已过期", render_markdown(report))

    def test_report_hides_legacy_pending_events_for_unwatched_items(self):
        self.store.ingest(self.snapshot())
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000)]))
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("UPDATE items SET watch=0")
        self.assertFalse(self.store.build_report()["alerts"])

    def test_target_context_migration_preserves_existing_user_goal(self):
        legacy_db = Path(self.temp.name) / "legacy.sqlite3"
        with closing(sqlite3.connect(legacy_db)) as connection, connection:
            connection.execute("""CREATE TABLE items (
                id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
                account_key TEXT NOT NULL, product_id TEXT NOT NULL, sku_id TEXT NOT NULL,
                spec_text TEXT NOT NULL, title TEXT NOT NULL, shop TEXT NOT NULL, url TEXT NOT NULL,
                quantity INTEGER NOT NULL, price_fen INTEGER NOT NULL, price_kind TEXT NOT NULL,
                promotion_text TEXT NOT NULL, region_key TEXT NOT NULL, watch INTEGER NOT NULL DEFAULT 1,
                target_fen INTEGER, last_seen TEXT NOT NULL, first_seen TEXT NOT NULL)""")
            connection.execute("INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                "legacy", "legacy-id", "jd", "default", "123456", "123456", "黑色", "商品", "店铺",
                "https://item.jd.com/123456.html", 2, 10000, "cart_display", "", "济南", 1, 9000,
                self.now.isoformat(), self.now.isoformat()))
        upgraded = Store(legacy_db).list_items()[0]
        self.assertEqual(upgraded["target_fen"], 9000)
        self.assertEqual(upgraded["target_context"], {"quantity": 2, "region_key": "济南", "price_kind": "cart_display"})
        self.assertTrue(upgraded["target_context_matches"])
        self.assertNotIn("target_context_json", upgraded)

    def test_markdown_explains_target_context_mismatch(self):
        self.store.ingest(self.snapshot())
        self.store.update_item(self.item()["id"], {"target_fen": 9000})
        self.advance(minutes=1)
        self.store.ingest(self.snapshot([self.row(8000, quantity=2)]))
        rendered = render_markdown(self.store.build_report())
        self.assertIn("目标价口径不同", rendered)

    def test_report_markdown_escapes_untrusted_product_text(self):
        self.store.ingest(self.snapshot([self.row(title="<script>alert(1)</script> | [click](javascript:x)")]))
        rendered = render_markdown(self.store.build_report())
        self.assertNotIn("<script>", rendered)
        self.assertIn("&lt;script&gt;", rendered)
        self.assertIn("\\|", rendered)
        self.assertIn("真实账号", rendered)
        self.assertIn("数据摘要", rendered)

    def test_invalid_item_updates_do_not_change_user_settings(self):
        self.store.ingest(self.snapshot())
        identity = self.item()["id"]
        for fields in ({"watch": 1}, {"target_fen": 0}, {"target_fen": 1.5}, {"url": "https://evil.example"}, {}):
            with self.subTest(fields=fields):
                with self.assertRaises(ValueError):
                    self.store.update_item(identity, fields)
        self.assertTrue(self.item()["watch"])
        self.assertIsNone(self.item()["target_fen"])


if __name__ == "__main__":
    unittest.main()
